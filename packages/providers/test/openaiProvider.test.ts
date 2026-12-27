// OpenAI provider request-shape tests (fetch stubbed, no real API calls).

import { afterEach, describe, expect, it, vi } from "vitest";
import { mapOpenAIUsage, OpenAIProvider } from "../src/openai.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

function sseResponse(frames: string[]): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(enc.encode(frames[i]!));
        i++;
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** A 200 whose body errors before any frame — the mid-body network drop. */
function droppedBodyResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error("socket reset"));
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Emits the frames, then stalls forever (never closes) so the caller can
 * abort mid-read. */
function stallingResponse(frames: string[]): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(enc.encode(frames[i]!));
        i++;
      }
      // else: never close — park the read like a model that stopped sending.
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const DONE = ['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"];

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

describe("OpenAIProvider request shape", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends prompt_cache_key when provided (cache affinity)", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse(DONE);
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        promptCacheKey: "ses_abc123",
      }),
    );
    expect(body?.prompt_cache_key).toBe("ses_abc123");
  });

  it("omits prompt_cache_key when not provided", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse(DONE);
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(body && "prompt_cache_key" in body).toBe(false);
  });

  it("uses the OpenAI dialect URL + Bearer auth by default", async () => {
    let url: string | undefined;
    let headers: Record<string, string> | undefined;
    vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
      url = u;
      headers = init.headers as Record<string, string>;
      return sseResponse(DONE);
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(url).toBe("https://example.com/v1/chat/completions");
    expect(headers?.authorization).toBe("Bearer k");
    expect(headers && "api-key" in headers).toBe(false);
  });

  it("flags a truncated Chat Completions stream (no [DONE], no finish_reason)", async () => {
    vi.stubGlobal("fetch", async () => sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n']));
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const events = await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(events.some((e) => e.kind === "error" && /stream ended unexpectedly/.test(e.message))).toBe(true);
    expect(events.some((e) => e.kind === "done")).toBe(false);
  });

  it("accepts a terminal finish_reason even when [DONE] is omitted", async () => {
    vi.stubGlobal("fetch", async () => sseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n']));
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const events = await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(events.some((e) => e.kind === "error")).toBe(false);
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });

  it("re-issues the request when the body dies before any event", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      return calls === 1 ? droppedBodyResponse() : sseResponse(DONE);
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const events = await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(calls).toBe(2);
    expect(events.some((e) => e.kind === "error")).toBe(false);
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });

  it("does not re-issue once a delta was yielded — the error surfaces instead", async () => {
    let calls = 0;
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
        setTimeout(() => controller.error(new Error("socket reset")), 10);
      },
    });
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const events = await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(calls).toBe(1);
    expect(events.some((e) => e.kind === "error" && /stream read failed/.test(e.message))).toBe(true);
    expect(events.some((e) => e.kind === "done")).toBe(false);
  });

  it("ends cleanly (no truncation error) when the caller aborts mid-stream", async () => {
    const ac = new AbortController();
    vi.stubGlobal("fetch", async () => stallingResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n']));
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const events: StreamEvent[] = [];
    for await (const ev of p.stream({
      model: "gpt-4o",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      signal: ac.signal,
    })) {
      events.push(ev);
      if (ev.kind === "text_delta") ac.abort();
    }
    expect(events.some((e) => e.kind === "error")).toBe(false);
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });

  it("keeps the baseURL as-is when appendV1 is false (root-served API)", async () => {
    // Copilot serves /chat/completions at the root; inserting /v1 there is a
    // 404 page not found from its gateway.
    let url: string | undefined;
    vi.stubGlobal("fetch", async (u: string) => {
      url = u;
      return sseResponse(DONE);
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://api.githubcopilot.com",
      appendV1: false,
    });
    await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(url).toBe("https://api.githubcopilot.com/chat/completions");
  });

  it("merges custom headers but keeps Bearer auth winning", async () => {
    let headers: Record<string, string> | undefined;
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      headers = init.headers as Record<string, string>;
      return sseResponse(DONE);
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/inference/openai/v1",
      headers: {
        "X-Title": "CodePilot",
        Authorization: "Bearer overwritten",
      },
    });
    await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(headers?.["X-Title"]).toBe("CodePilot");
    expect(headers?.authorization).toBe("Bearer k");
  });

  it("posts Responses dialect under an inference gateway baseURL", async () => {
    let url: string | undefined;
    vi.stubGlobal("fetch", async (u: string) => {
      url = u;
      return sseResponse(['event: response.completed\ndata: {"response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n']);
    });
    const p = new OpenAIProvider({
      apiStyle: "responses",
      apiKey: "k",
      baseURL: "https://gateway.example/inference/openai/v1",
    });
    await collect(
      p.stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(url).toBe("https://gateway.example/inference/openai/v1/responses");
  });

  it("emits response_format json_schema when responseFormat is set", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse(DONE);
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        responseFormat: {
          name: "answer",
          schema: {
            type: "object",
            properties: { x: { type: "string" } },
            required: ["x"],
          },
        },
      }),
    );
    const rf = body?.response_format as {
      type: string;
      json_schema: {
        name: string;
        strict: boolean;
        schema: Record<string, unknown>;
      };
    };
    expect(rf.type).toBe("json_schema");
    expect(rf.json_schema.name).toBe("answer");
    expect(rf.json_schema.strict).toBe(true); // defaults to true
    expect(rf.json_schema.schema).toMatchObject({ type: "object" });
  });

  it("omits response_format when responseFormat is not set", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse(DONE);
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(body && "response_format" in body).toBe(false);
  });
});

describe("OpenAIProvider.fim (native fill-in-the-middle)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("POSTs prompt+suffix to /v1/completions and returns choices[0].text", async () => {
    let url: string | undefined;
    let body: Record<string, unknown> | undefined;
    let headers: Record<string, string> | undefined;
    vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
      url = u;
      body = JSON.parse(init.body as string);
      headers = init.headers as Record<string, string>;
      return new Response(JSON.stringify({ choices: [{ text: "return 1;" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const r = await p.fim({
      model: "deepseek-coder",
      prefix: "function f() {\n  ",
      suffix: "\n}",
      maxTokens: 64,
    });
    expect(url).toBe("https://example.com/v1/completions");
    expect(body?.prompt).toBe("function f() {\n  ");
    expect(body?.suffix).toBe("\n}");
    expect(body?.stream).toBe(false);
    expect(body?.max_tokens).toBe(64);
    expect(headers?.authorization).toBe("Bearer k");
    expect(r.text).toBe("return 1;");
  });

  it("appends /v1 when baseURL omits it", async () => {
    let url: string | undefined;
    vi.stubGlobal("fetch", async (u: string) => {
      url = u;
      return new Response(JSON.stringify({ choices: [{ text: "x" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com",
    });
    await p.fim({ model: "m", prefix: "a", suffix: "b" });
    expect(url).toBe("https://example.com/v1/completions");
  });

  it("returns empty text when the response has no choices", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const r = await p.fim({ model: "m", prefix: "a", suffix: "b" });
    expect(r.text).toBe("");
  });

  it("throws on a non-OK response (caller fast-fails)", async () => {
    vi.stubGlobal("fetch", async () => new Response("bad model", { status: 400 }));
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    await expect(p.fim({ model: "m", prefix: "a", suffix: "b" })).rejects.toThrow(/FIM 400/);
  });

  it("rejects FIM on the Azure dialect", async () => {
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.openai.azure.com",
      apiStyle: "azure",
      azureApiVersion: "2024-10-21",
    });
    await expect(p.fim({ model: "m", prefix: "a", suffix: "b" })).rejects.toThrow(/Azure/);
  });
});

describe("OpenAIProvider reasoning stream", () => {
  afterEach(() => vi.restoreAllMocks());

  it("surfaces delta.reasoning_content as thinking_delta (DeepSeek/GLM/Qwen)", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"let me "}}]}\n\n',
        'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"the answer"}}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    );
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const events = await collect(
      p.stream({
        model: "glm-5.2",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    const thinking = events.filter((e) => e.kind === "thinking_delta");
    const text = events.filter((e) => e.kind === "text_delta");
    expect(thinking.map((e) => (e as { text: string }).text)).toEqual(["let me ", "think"]);
    expect(text.map((e) => (e as { text: string }).text)).toEqual(["the answer"]);
    // Thinking must lead the visible answer in stream order.
    expect(events.findIndex((e) => e.kind === "thinking_delta")).toBeLessThan(events.findIndex((e) => e.kind === "text_delta"));
  });

  it("also accepts the alternate `reasoning` field name", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse(['data: {"choices":[{"delta":{"reasoning":"hmm"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"done"}}]}\n\n', "data: [DONE]\n\n"]),
    );
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const events = await collect(
      p.stream({
        model: "deepseek-reasoner",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(events.filter((e) => e.kind === "thinking_delta").map((e) => (e as { text: string }).text)).toEqual(["hmm"]);
  });

  it("does not emit thinking_delta for ordinary content-only responses", async () => {
    vi.stubGlobal("fetch", async () => sseResponse(DONE));
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
    });
    const events = await collect(
      p.stream({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(events.some((e) => e.kind === "thinking_delta")).toBe(false);
  });
});

describe("OpenAIProvider Azure dialect", () => {
  afterEach(() => vi.restoreAllMocks());

  it("routes by deployment + api-version and uses the api-key header", async () => {
    let url: string | undefined;
    let headers: Record<string, string> | undefined;
    vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
      url = u;
      headers = init.headers as Record<string, string>;
      return sseResponse(DONE);
    });
    const p = new OpenAIProvider({
      apiStyle: "azure",
      azureApiVersion: "2024-10-21",
      apiKey: "secret",
      baseURL: "https://my-res.openai.azure.com",
      defaultModel: "my-gpt4o-deploy",
    });
    await collect(
      p.stream({
        model: "my-gpt4o-deploy",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(url).toBe("https://my-res.openai.azure.com/openai/deployments/my-gpt4o-deploy/chat/completions?api-version=2024-10-21");
    // Azure authenticates with an api-key header, not a Bearer token.
    expect(headers?.["api-key"]).toBe("secret");
    expect(headers && "authorization" in headers).toBe(false);
  });

  it("falls back to a default api-version when none is given", async () => {
    let url: string | undefined;
    vi.stubGlobal("fetch", async (u: string) => {
      url = u;
      return sseResponse(DONE);
    });
    const p = new OpenAIProvider({
      apiStyle: "azure",
      apiKey: "secret",
      baseURL: "https://my-res.openai.azure.com/",
      defaultModel: "d",
    });
    await collect(
      p.stream({
        model: "d",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(url).toMatch(/\?api-version=\d{4}-\d{2}-\d{2}$/);
    // Trailing slash on baseURL must not double up.
    expect(url).not.toContain(".com//openai");
  });
});

describe("OpenAIProvider Responses dialect", () => {
  afterEach(() => vi.restoreAllMocks());

  function responsesProvider() {
    return new OpenAIProvider({
      apiStyle: "responses",
      apiKey: "k",
      baseURL: "https://example.com/v1",
      defaultModel: "gpt-5",
    });
  }

  it("posts to /v1/responses with instructions/input/flattened tools", async () => {
    let url: string | undefined;
    let body: Record<string, unknown> | undefined;
    let headers: Record<string, string> | undefined;
    vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
      url = u;
      headers = init.headers as Record<string, string>;
      body = JSON.parse(init.body as string);
      return sseResponse(['event: response.completed\ndata: {"response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n']);
    });
    await collect(
      responsesProvider().stream({
        model: "gpt-5",
        systemPrompt: "be terse",
        maxTokens: 256,
        reasoningEffort: "high",
        tools: [
          {
            name: "read_file",
            description: "read a file",
            inputSchema: { type: "object" },
          },
        ],
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(url).toBe("https://example.com/v1/responses");
    expect(headers?.authorization).toBe("Bearer k");
    // System prompt → top-level instructions; messages → input items.
    expect(body?.instructions).toBe("be terse");
    expect(body?.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "hi" }] }]);
    // Token cap is max_output_tokens; reasoning is an object.
    expect(body?.max_output_tokens).toBe(256);
    expect(body?.reasoning).toMatchObject({ effort: "high" });
    // Tools are flattened (no nested function object).
    expect(body?.tools).toEqual([
      {
        type: "function",
        name: "read_file",
        description: "read a file",
        parameters: { type: "object" },
      },
    ]);
  });

  it("reports a truncated Responses stream without a terminal event", async () => {
    vi.stubGlobal("fetch", async () => sseResponse(['event: response.output_text.delta\ndata: {"delta":"hi"}\n\n']));
    const events = await collect(
      responsesProvider().stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(events.some((e) => e.kind === "error" && /no response\.completed/.test(e.message))).toBe(true);
    expect(events.some((e) => e.kind === "done")).toBe(false);
  });

  it("re-issues a Responses request when the body dies before any event", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      return calls === 1
        ? droppedBodyResponse()
        : sseResponse(['event: response.completed\ndata: {"response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n']);
    });
    const events = await collect(
      responsesProvider().stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(calls).toBe(2);
    expect(events.some((e) => e.kind === "error")).toBe(false);
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });

  it("replays encrypted reasoning items on the next stateless call", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string) as Record<string, unknown>;
      return sseResponse(['event: response.completed\ndata: {"response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n']);
    });
    await collect(
      responsesProvider().stream({
        model: "gpt-5",
        reasoningEffort: "high",
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "why", signature: "enc", id: "rs_1" },
              { type: "text", text: "answer" },
            ],
          },
          { role: "user", content: [{ type: "text", text: "go on" }] },
        ],
      }),
    );
    expect(body?.store).toBe(false);
    expect(body?.include).toEqual(["reasoning.encrypted_content"]);
    const input = body?.input as Array<Record<string, unknown>>;
    const reasoning = input.find((i) => i.type === "reasoning");
    expect(reasoning).toMatchObject({
      id: "rs_1",
      summary: [{ type: "summary_text", text: "why" }],
      encrypted_content: "enc",
    });
  });

  it("seals a replayable thinking_block from a Responses reasoning item", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        'event: response.output_item.done\ndata: {"item":{"type":"reasoning","id":"rs_1","encrypted_content":"enc"}}\n\n',
        'event: response.completed\ndata: {"response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
      ]),
    );
    const events = await collect(
      responsesProvider().stream({
        model: "gpt-5",
        reasoningEffort: "high",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    const block = events.find((e) => e.kind === "thinking_block") as { id?: string; signature?: string } | undefined;
    expect(block).toMatchObject({ id: "rs_1", signature: "enc" });
  });

  it("maps output_text/reasoning deltas to text/thinking events in order", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        'event: response.reasoning_summary_text.delta\ndata: {"delta":"let me "}\n\n',
        'event: response.reasoning_summary_text.delta\ndata: {"delta":"think"}\n\n',
        'event: response.output_text.delta\ndata: {"delta":"the answer"}\n\n',
        'event: response.completed\ndata: {"response":{"usage":{"input_tokens":5,"output_tokens":3,"input_tokens_details":{"cached_tokens":2}}}}\n\n',
      ]),
    );
    const events = await collect(
      responsesProvider().stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    const thinking = events.filter((e) => e.kind === "thinking_delta");
    const text = events.filter((e) => e.kind === "text_delta");
    expect(thinking.map((e) => (e as { text: string }).text)).toEqual(["let me ", "think"]);
    expect(text.map((e) => (e as { text: string }).text)).toEqual(["the answer"]);
    expect(events.findIndex((e) => e.kind === "thinking_delta")).toBeLessThan(events.findIndex((e) => e.kind === "text_delta"));
    // Normalized invariant: input = full-price uncached portion (5 total - 2 cached = 3).
    const usage = events.find((e) => e.kind === "usage") as { usage: { input: number; output: number; cacheRead?: number } } | undefined;
    expect(usage?.usage).toMatchObject({ input: 3, output: 3, cacheRead: 2 });
    // The stream terminates with a done event (no [DONE] sentinel on the wire).
    expect(events[events.length - 1]).toMatchObject({ kind: "done" });
  });

  it("assembles a tool call from added/arguments.delta/done events", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        'event: response.output_item.added\ndata: {"item_id":"it1","item":{"type":"function_call","call_id":"call_1","name":"read_file","arguments":""}}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"item_id":"it1","delta":"{\\"path\\":"}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"item_id":"it1","delta":"\\"a.ts\\"}"}\n\n',
        'event: response.output_item.done\ndata: {"item_id":"it1","item":{"type":"function_call","call_id":"call_1","name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}\n\n',
        'event: response.completed\ndata: {"response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
      ]),
    );
    const events = await collect(
      responsesProvider().stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "read a.ts" }] }],
      }),
    );
    const deltas = events.filter((e) => e.kind === "tool_input_delta");
    expect(deltas.length).toBe(2);
    // The block name rides every input delta so consumers can shape previews
    // before the seal.
    expect(deltas.every((e) => (e as { toolName?: string }).toolName === "read_file")).toBe(true);
    const call = events.find((e) => e.kind === "tool_call") as { toolCall: { id: string; name: string; input: unknown } } | undefined;
    expect(call?.toolCall).toMatchObject({
      id: "call_1",
      name: "read_file",
      input: { path: "a.ts" },
    });
    // Exactly one tool_call (no duplicate from the fallback flush).
    expect(events.filter((e) => e.kind === "tool_call").length).toBe(1);
  });

  it("surfaces a failed response as an error event", async () => {
    vi.stubGlobal("fetch", async () => sseResponse(['event: response.failed\ndata: {"response":{"error":{"message":"model overloaded"}}}\n\n']));
    const events = await collect(
      responsesProvider().stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    const err = events.find((e) => e.kind === "error") as { message: string } | undefined;
    expect(err?.message).toBe("model overloaded");
    // No done after an error (we return early).
    expect(events.some((e) => e.kind === "done")).toBe(false);
  });

  it("maps tool_use history to function_call input items", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse(['event: response.completed\ndata: {"response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n']);
    });
    await collect(
      responsesProvider().stream({
        model: "gpt-5",
        messages: [
          { role: "user", content: [{ type: "text", text: "read a.ts" }] },
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "call_1",
                name: "read_file",
                input: { path: "a.ts" },
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                toolCallId: "call_1",
                content: "contents",
              },
            ],
          },
        ],
      }),
    );
    const input = body?.input as Array<Record<string, unknown>>;
    expect(input).toContainEqual({
      type: "function_call",
      call_id: "call_1",
      name: "read_file",
      arguments: JSON.stringify({ path: "a.ts" }),
    });
    expect(input).toContainEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "contents",
    });
  });
});

describe("OpenAIProvider reasoning wire (catalog-driven)", () => {
  afterEach(() => vi.restoreAllMocks());

  async function capture(opts: Partial<Parameters<OpenAIProvider["stream"]>[0]>, apiStyle?: "openai" | "responses") {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([apiStyle === "responses" ? 'event: response.completed\ndata: {"response":{"usage":{}}}\n\n' : "data: [DONE]\n\n"]);
    });
    const p = new OpenAIProvider({
      apiKey: "k",
      baseURL: "https://example.com/v1",
      ...(apiStyle ? { apiStyle } : {}),
    });
    await collect(
      p.stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        ...opts,
      }),
    );
    return body;
  }

  it("defaults to reasoning_effort when the catalog has no row", async () => {
    const body = await capture({ reasoningEffort: "high" });
    expect(body?.reasoning_effort).toBe("high");
  });

  it("honours the catalog field name for effort wires", async () => {
    const body = await capture({
      reasoningEffort: "max",
      reasoningWire: { kind: "effort", field: "reasoning_effort" },
    });
    expect(body?.reasoning_effort).toBe("max");
  });

  it("sets the Responses dialect path + summary from a dotted effort wire", async () => {
    const body = await capture(
      {
        reasoningEffort: "xhigh",
        reasoningWire: {
          kind: "effort",
          field: "reasoning.effort",
          summary: "auto",
        },
      },
      "responses",
    );
    expect(body?.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
  });

  it("sends a toggle instead of a level for toggle-wired models (kimi-k2)", async () => {
    const body = await capture({
      reasoningEffort: "high",
      reasoningWire: { kind: "toggle", field: "thinking" },
    });
    expect(body?.thinking).toEqual({ type: "enabled" });
    expect(body?.reasoning_effort).toBeUndefined();
  });
});

describe("mapOpenAIUsage", () => {
  it("maps chat + DeepSeek + Anthropic-gateway cache fields", () => {
    expect(
      mapOpenAIUsage({
        prompt_tokens: 100,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 80 },
      }),
    ).toMatchObject({ input: 20, output: 10, cacheRead: 80 });

    expect(
      mapOpenAIUsage({
        prompt_tokens: 50,
        completion_tokens: 5,
        prompt_cache_hit_tokens: 40,
      }),
    ).toMatchObject({ input: 10, output: 5, cacheRead: 40 });

    expect(
      mapOpenAIUsage({
        input_tokens: 20,
        output_tokens: 3,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 200,
      }),
    ).toMatchObject({ input: 20, output: 3, cacheRead: 1000, cacheWrite: 200 });
  });
});
