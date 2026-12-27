// Gemini provider: request shaping + SSE parsing (text / thinking / tool
// calls / usage) + message mapping. fetch is stubbed; no real API calls.

import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiProvider, resolveGeminiThinkingBudget, toGeminiContents } from "../src/gemini.js";
import type { ProviderMessage, StreamEvent } from "@codepilot/contracts/chatProvider.js";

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

/** Gemini streams `alt=sse` frames: each `data:` line is one chunk. */
function chunk(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

describe("GeminiProvider streaming", () => {
  afterEach(() => vi.restoreAllMocks());

  it("honours a custom gateway baseURL and request headers", async () => {
    let captured: { url: string; headers: Record<string, string> } | undefined;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      captured = { url, headers: init.headers as Record<string, string> };
      return sseResponse([
        chunk({
          candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        }),
      ]);
    });
    const p = new GeminiProvider({
      apiKey: "k",
      baseURL: "https://gateway.example/inference/google/v1beta",
      headers: { "X-Gateway": "1" },
    });
    await collect(
      p.stream({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(captured?.url).toBe("https://gateway.example/inference/google/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=k");
    expect(captured?.headers["X-Gateway"]).toBe("1");
  });

  it("sends system instruction + tools and parses text, tool calls and usage", async () => {
    let captured: { url: string; body: Record<string, unknown> } | undefined;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      captured = { url, body: JSON.parse(init.body as string) };
      return sseResponse([
        chunk({ candidates: [{ content: { parts: [{ text: "Hello " }] } }] }),
        chunk({ candidates: [{ content: { parts: [{ text: "world" }] } }] }),
        chunk({
          candidates: [
            {
              content: {
                parts: [{ functionCall: { name: "do_it", args: { x: 1 } } }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7 },
        }),
      ]);
    });

    const p = new GeminiProvider({ apiKey: "k" });
    const events = await collect(
      p.stream({
        model: "gemini-2.5-flash",
        systemPrompt: "SYS",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [
          {
            name: "do_it",
            description: "d",
            inputSchema: { type: "object", $schema: "x", properties: {} },
          },
        ],
      }),
    );

    // Request shape
    expect(captured?.url).toContain(":streamGenerateContent");
    expect(captured?.url).toContain("alt=sse");
    expect(captured?.url).toContain("key=k");
    expect(captured?.body.systemInstruction).toEqual({
      parts: [{ text: "SYS" }],
    });
    // $schema stripped from the tool parameters.
    const tools = captured?.body.tools as Array<{
      functionDeclarations: Array<{ parameters: Record<string, unknown> }>;
    }>;
    expect(tools[0]!.functionDeclarations[0]!.parameters).not.toHaveProperty("$schema");

    // Streamed events
    const text = events
      .filter((e) => e.kind === "text_delta")
      .map((e) => (e as { text: string }).text)
      .join("");
    expect(text).toBe("Hello world");
    const calls = events.filter((e) => e.kind === "tool_call");
    expect(calls).toHaveLength(1);
    expect((calls[0] as { toolCall: { name: string; input: unknown } }).toolCall).toMatchObject({ name: "do_it", input: { x: 1 } });
    const usage = events.find((e) => e.kind === "usage") as { usage: { input: number; output: number } } | undefined;
    expect(usage?.usage).toMatchObject({ input: 12, output: 7 });
    const done = events.find((e) => e.kind === "done") as { finishReason: string } | undefined;
    expect(done?.finishReason).toBe("stop");
  });

  it("maps thinking parts to thinking_delta", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({
          candidates: [{ content: { parts: [{ text: "reasoning...", thought: true }] } }],
        }),
        chunk({
          candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }],
        }),
      ]),
    );
    const p = new GeminiProvider({ apiKey: "k" });
    const events = await collect(
      p.stream({
        model: "gemini-2.5-pro",
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    expect(
      events
        .filter((e) => e.kind === "thinking_delta")
        .map((e) => (e as { text: string }).text)
        .join(""),
    ).toBe("reasoning...");
    expect(
      events
        .filter((e) => e.kind === "text_delta")
        .map((e) => (e as { text: string }).text)
        .join(""),
    ).toBe("answer");
  });

  it("seals thoughtSignature so a later turn can replay it", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({
          candidates: [
            {
              content: {
                parts: [{ text: "plan", thought: true, thoughtSignature: "sig-g" }],
              },
            },
          ],
        }),
        chunk({
          candidates: [
            {
              content: {
                parts: [{ functionCall: { name: "bash", args: { command: "ls" } } }],
              },
              finishReason: "STOP",
            },
          ],
        }),
      ]),
    );
    const p = new GeminiProvider({ apiKey: "k" });
    const events = await collect(
      p.stream({
        model: "gemini-2.5-pro",
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    expect(events.find((e) => e.kind === "thinking_block")).toMatchObject({
      signature: "sig-g",
    });
  });

  it("surfaces an inline error object", async () => {
    vi.stubGlobal("fetch", async () => sseResponse([chunk({ error: { message: "quota exceeded" } })]));
    const p = new GeminiProvider({ apiKey: "k" });
    const events = await collect(
      p.stream({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    const err = events.find((e) => e.kind === "error") as { message: string } | undefined;
    expect(err?.message).toBe("quota exceeded");
  });

  it("surfaces a non-200 HTTP error", async () => {
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 400 }));
    const p = new GeminiProvider({ apiKey: "k" });
    const events = await collect(
      p.stream({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    expect((events.find((e) => e.kind === "error") as { message: string }).message).toContain("Gemini 400");
  });

  it("throws without an API key (and no env)", () => {
    const prevG = process.env.GEMINI_API_KEY;
    const prevA = process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    try {
      expect(() => new GeminiProvider({})).toThrow(/missing API key/);
    } finally {
      if (prevG !== undefined) process.env.GEMINI_API_KEY = prevG;
      if (prevA !== undefined) process.env.GOOGLE_API_KEY = prevA;
    }
  });

  it("maps reasoningEffort to a thinking budget when no explicit budget is set", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([chunk({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })]);
    });
    const p = new GeminiProvider({ apiKey: "k" });
    await collect(
      p.stream({
        model: "gemini-2.5-pro",
        reasoningEffort: "high",
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    const gen = body?.generationConfig as { thinkingConfig?: { thinkingBudget?: number } } | undefined;
    expect(gen?.thinkingConfig?.thinkingBudget).toBe(24_000);
  });

  it("prefers an explicit thinkingBudget over reasoningEffort", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([chunk({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })]);
    });
    const p = new GeminiProvider({ apiKey: "k" });
    await collect(
      p.stream({
        model: "gemini-2.5-pro",
        reasoningEffort: "high",
        thinkingBudget: 2048,
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    const gen = body?.generationConfig as { thinkingConfig?: { thinkingBudget?: number } } | undefined;
    expect(gen?.thinkingConfig?.thinkingBudget).toBe(2048);
  });

  it("clamps thinking inside an explicit total output ceiling", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([chunk({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })]);
    });
    const p = new GeminiProvider({ apiKey: "k" });
    await collect(
      p.stream({
        model: "gemini-2.5-pro",
        maxTokens: 32_000,
        thinkingBudget: 32_000,
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    const gen = body?.generationConfig as
      | {
          maxOutputTokens?: number;
          thinkingConfig?: { thinkingBudget?: number };
        }
      | undefined;
    expect(gen?.maxOutputTokens).toBe(32_000);
    expect(gen?.thinkingConfig?.thinkingBudget).toBe(27_904);
  });

  it("uses the model hard output cap when the caller did not set a total ceiling", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([chunk({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })]);
    });
    const p = new GeminiProvider({ apiKey: "k" });
    await collect(
      p.stream({
        model: "gemini-2.5-pro",
        maxOutputTokens: 32_000,
        thinkingBudget: 32_000,
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    const gen = body?.generationConfig as
      | {
          maxOutputTokens?: number;
          thinkingConfig?: { thinkingBudget?: number };
        }
      | undefined;
    expect(gen?.maxOutputTokens).toBe(32_000);
    expect(gen?.thinkingConfig?.thinkingBudget).toBe(27_904);
  });

  it("uses a per-model catalog budget in the actual request", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([chunk({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })]);
    });
    const p = new GeminiProvider({ apiKey: "k" });
    await collect(
      p.stream({
        model: "gemini-2.5-pro",
        reasoningEffort: "high",
        reasoningWire: {
          kind: "budget",
          field: "generationConfig.thinkingConfig.thinkingBudget",
          budgets: { high: 24_576 },
        },
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    const gen = body?.generationConfig as { thinkingConfig?: { thinkingBudget?: number } } | undefined;
    expect(gen?.thinkingConfig?.thinkingBudget).toBe(24_576);
  });

  it("omits thinkingConfig when neither budget nor effort is set", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([chunk({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })]);
    });
    const p = new GeminiProvider({ apiKey: "k" });
    await collect(
      p.stream({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    const gen = body?.generationConfig as { thinkingConfig?: unknown } | undefined;
    expect(gen?.thinkingConfig).toBeUndefined();
  });

  it("disables thinking when the explicit budget is zero (effort ignored)", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([chunk({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })]);
    });
    const p = new GeminiProvider({ apiKey: "k" });
    await collect(
      p.stream({
        model: "gemini-2.5-pro",
        reasoningEffort: "high",
        thinkingBudget: 0,
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }),
    );
    const gen = body?.generationConfig as { thinkingConfig?: unknown } | undefined;
    expect(gen?.thinkingConfig).toBeUndefined();
  });
});

describe("resolveGeminiThinkingBudget", () => {
  it("maps each effort tier to a budget", () => {
    expect(resolveGeminiThinkingBudget(undefined, "low")).toBe(4096);
    expect(resolveGeminiThinkingBudget(undefined, "medium")).toBe(10_000);
    expect(resolveGeminiThinkingBudget(undefined, "high")).toBe(24_000);
  });

  it("returns 0 (off) when neither is set", () => {
    expect(resolveGeminiThinkingBudget(undefined, undefined)).toBe(0);
  });

  it("lets an explicit positive budget win and floors it", () => {
    expect(resolveGeminiThinkingBudget(5000.7, "high")).toBe(5000);
  });

  it("treats a zero/negative explicit budget as off, ignoring effort", () => {
    expect(resolveGeminiThinkingBudget(0, "high")).toBe(0);
    expect(resolveGeminiThinkingBudget(-1, "high")).toBe(0);
  });

  it("prefers a per-model catalog budget over the shared table", () => {
    const wire = {
      kind: "budget" as const,
      field: "generationConfig.thinkingConfig.thinkingBudget",
      budgets: { high: 24_576 },
    };
    expect(resolveGeminiThinkingBudget(undefined, "high", wire)).toBe(24_576);
    // Levels without an override still fall back to the shared table.
    expect(resolveGeminiThinkingBudget(undefined, "medium", wire)).toBe(10_000);
  });
});

describe("GeminiProvider stream termination", () => {
  afterEach(() => vi.restoreAllMocks());

  it("surfaces an error when the stream ends without any finishReason", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        chunk({
          candidates: [{ content: { parts: [{ text: "partial answer" }] } }],
        }),
      ]),
    );
    const p = new GeminiProvider({ apiKey: "k", maxRetries: 0 });
    const events = await collect(
      p.stream({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    // The partial text was produced, so no silent retry — the agent's own
    // partial-output recovery handles it. Critically there is NO clean done.
    const errors = events.filter((e) => e.kind === "error");
    expect(errors).toHaveLength(1);
    expect((errors[0] as { message: string }).message).toContain("no finishReason");
    expect(events.find((e) => e.kind === "done")).toBeUndefined();
  });

  it("re-issues the request when the stream dies before producing anything", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      if (calls === 1) {
        // First attempt: stream ends immediately with no frames at all.
        return sseResponse([]);
      }
      return sseResponse([
        chunk({
          candidates: [
            {
              content: { parts: [{ text: "recovered" }] },
              finishReason: "STOP",
            },
          ],
        }),
      ]);
    });
    const retries: string[] = [];
    const p = new GeminiProvider({ apiKey: "k", maxRetries: 0 });
    const events = await collect(
      p.stream({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        onRetry: ({ reason }) => {
          retries.push(reason);
        },
      }),
    );
    expect(calls).toBe(2);
    expect(retries).toHaveLength(1);
    const text = events
      .filter((e) => e.kind === "text_delta")
      .map((e) => (e as { text: string }).text)
      .join("");
    expect(text).toBe("recovered");
    expect(events.find((e) => e.kind === "done")).toBeDefined();
  });

  it("does not retry once content was produced (no duplicate deltas)", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return sseResponse([chunk({ candidates: [{ content: { parts: [{ text: "half" }] } }] })]);
    });
    const p = new GeminiProvider({ apiKey: "k", maxRetries: 0 });
    const events = await collect(
      p.stream({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(calls).toBe(1);
    const text = events
      .filter((e) => e.kind === "text_delta")
      .map((e) => (e as { text: string }).text)
      .join("");
    expect(text).toBe("half");
  });

  it("a user abort is a clean stop, not a truncation", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", async (_url: string, _init: RequestInit) => {
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(enc.encode(chunk({ candidates: [{ content: { parts: [{ text: "x" }] } }] })));
          controller.abort();
        },
      });
      return new Response(body, { status: 200 });
    });
    const p = new GeminiProvider({ apiKey: "k", maxRetries: 0 });
    const events = await collect(
      p.stream({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        signal: controller.signal,
      }),
    );
    expect(events.filter((e) => e.kind === "error")).toHaveLength(0);
  });
});

describe("toGeminiContents mapping", () => {
  it("maps roles, tool_use and tool_result parts", () => {
    const messages: ProviderMessage[] = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "fn", input: { a: 1 } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: "t1",
            content: "result-text",
            name: "fn",
          },
        ],
      },
    ];
    const out = toGeminiContents(messages) as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    expect(out[0]).toEqual({ role: "user", parts: [{ text: "hi" }] });
    expect(out[1]!.role).toBe("model");
    expect(out[1]!.parts[0]).toEqual({
      functionCall: { id: "t1", name: "fn", args: { a: 1 } },
    });
    expect(out[2]!.role).toBe("user");
    // functionResponse.name is the FUNCTION name; id pairs it to the call.
    expect(out[2]!.parts[0]).toMatchObject({
      functionResponse: {
        id: "t1",
        name: "fn",
        response: { result: "result-text" },
      },
    });
  });

  it("maps images to inlineData and folds stray system text into a user turn", () => {
    const out = toGeminiContents([
      { role: "system", content: [{ type: "text", text: "sys stray" }] },
      {
        role: "user",
        content: [{ type: "image", mediaType: "image/png", base64: "AAAA" }],
      },
    ]) as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(out[0]).toEqual({ role: "user", parts: [{ text: "sys stray" }] });
    expect(out[1]!.parts[0]).toEqual({
      inlineData: { mimeType: "image/png", data: "AAAA" },
    });
  });
});
