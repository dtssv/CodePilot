import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/anthropic.js";
import { GeminiProvider } from "../src/gemini.js";
import { OpenAIProvider } from "../src/openai.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "dialects");

const CALL: StreamChatOptions = {
  model: "recorded-model",
  messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
  tools: [{ name: "bash", description: "run", inputSchema: { type: "object" } }],
};

function sseResponse(name: string, status = 200): Response {
  const body = readFileSync(join(FIXTURES, name), "utf-8");
  return new Response(body, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

function jsonErrorResponse(name: string, status: number): Response {
  const body = readFileSync(join(FIXTURES, name), "utf-8");
  return new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

function bedrockResponse(name: string, status = 200): Response {
  const body = readFileSync(join(FIXTURES, name));
  return new Response(body, {
    status,
    headers: { "content-type": "application/vnd.amazon.eventstream" },
  });
}

function bedrockProvider(fixture: string): AnthropicProvider {
  return new AnthropicProvider({
    apiKey: "k",
    baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com",
    bedrock: { region: "us-east-1" },
    maxRetries: 0,
    fetch: async () => bedrockResponse(fixture),
  });
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("dialect stream recordings", () => {
  it("Anthropic records text, usage, and cache lanes", async () => {
    vi.stubGlobal("fetch", async () => sseResponse("anthropic-text.sse"));
    const events = await collect(new AnthropicProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    expect(events.some((e) => e.kind === "text_delta" && e.text === "hello")).toBe(true);
    const usage = events.find((e) => e.kind === "usage");
    expect(usage && usage.kind === "usage" && usage.usage.cacheRead).toBe(4);
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });

  it("Anthropic records a tool call", async () => {
    vi.stubGlobal("fetch", async () => sseResponse("anthropic-tool.sse"));
    const events = await collect(new AnthropicProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    const call = events.find((e) => e.kind === "tool_call");
    expect(call && call.kind === "tool_call" && call.toolCall.name).toBe("bash");
  });

  it("Anthropic records an HTTP JSON error without inventing content", async () => {
    vi.stubGlobal("fetch", async () => jsonErrorResponse("anthropic-http-error.json", 400));
    const events = await collect(new AnthropicProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    const error = events.find((e) => e.kind === "error");
    expect(error?.kind === "error" && error.message).toContain("text content blocks must be non-empty");
    expect(events.some((e) => e.kind === "text_delta")).toBe(false);
  });

  it("Anthropic records an in-stream SSE error frame", async () => {
    vi.stubGlobal("fetch", async () => sseResponse("anthropic-error.sse"));
    const events = await collect(new AnthropicProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    const error = events.find((e) => e.kind === "error");
    expect(error?.kind === "error" && error.message).toContain("Overloaded");
    expect(events.some((e) => e.kind === "text_delta")).toBe(false);
  });

  it("Chat Completions records text, usage, cache, and a tool call", async () => {
    vi.stubGlobal("fetch", async () => sseResponse("chat-text.sse"));
    const text = await collect(new OpenAIProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    expect(text.some((e) => e.kind === "text_delta" && e.text === "hello")).toBe(true);
    const usage = text.find((e) => e.kind === "usage");
    expect(usage && usage.kind === "usage" && usage.usage.cacheRead).toBe(4);

    vi.stubGlobal("fetch", async () => sseResponse("chat-tool.sse"));
    const tool = await collect(new OpenAIProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    const call = tool.find((e) => e.kind === "tool_call");
    expect(call && call.kind === "tool_call" && call.toolCall.name).toBe("bash");
  });

  it("Chat Completions records an HTTP JSON error", async () => {
    vi.stubGlobal("fetch", async () => jsonErrorResponse("chat-http-error.json", 401));
    const events = await collect(new OpenAIProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    const error = events.find((e) => e.kind === "error");
    expect(error?.kind === "error" && error.message).toContain("Incorrect API key provided");
    expect(events.some((e) => e.kind === "text_delta")).toBe(false);
  });

  it("Chat Completions records an in-stream SSE error frame", async () => {
    vi.stubGlobal("fetch", async () => sseResponse("chat-error.sse"));
    const events = await collect(new OpenAIProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    const error = events.find((e) => e.kind === "error");
    expect(error?.kind === "error" && error.message).toContain("server had an error");
  });

  it("Responses records text, usage, cache, and a tool call", async () => {
    vi.stubGlobal("fetch", async () => sseResponse("responses-text.sse"));
    const text = await collect(
      new OpenAIProvider({
        apiKey: "k",
        apiStyle: "responses",
        maxRetries: 0,
        responsesWebSocket: false,
      }).stream(CALL),
    );
    expect(text.some((e) => e.kind === "text_delta" && e.text === "hello")).toBe(true);
    const usage = text.find((e) => e.kind === "usage");
    expect(usage && usage.kind === "usage" && usage.usage.cacheRead).toBe(4);

    vi.stubGlobal("fetch", async () => sseResponse("responses-tool.sse"));
    const tool = await collect(
      new OpenAIProvider({
        apiKey: "k",
        apiStyle: "responses",
        maxRetries: 0,
        responsesWebSocket: false,
      }).stream(CALL),
    );
    const call = tool.find((e) => e.kind === "tool_call");
    expect(call && call.kind === "tool_call" && call.toolCall.name).toBe("bash");
  });

  it("Responses records an HTTP JSON error", async () => {
    vi.stubGlobal("fetch", async () => jsonErrorResponse("responses-http-error.json", 400));
    const events = await collect(
      new OpenAIProvider({
        apiKey: "k",
        apiStyle: "responses",
        maxRetries: 0,
        responsesWebSocket: false,
      }).stream(CALL),
    );
    const error = events.find((e) => e.kind === "error");
    expect(error?.kind === "error" && error.message).toContain("Previous response with id");
    expect(events.some((e) => e.kind === "text_delta")).toBe(false);
  });

  it("Responses records an in-stream failed event", async () => {
    vi.stubGlobal("fetch", async () => sseResponse("responses-error.sse"));
    const events = await collect(
      new OpenAIProvider({
        apiKey: "k",
        apiStyle: "responses",
        maxRetries: 0,
        responsesWebSocket: false,
      }).stream(CALL),
    );
    const error = events.find((e) => e.kind === "error");
    expect(error?.kind === "error" && error.message).toContain("model failed to generate");
  });

  it("Gemini records text, usage, cache, and a tool call", async () => {
    vi.stubGlobal("fetch", async () => sseResponse("gemini-text.sse"));
    const text = await collect(new GeminiProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    expect(text.some((e) => e.kind === "text_delta" && e.text === "hello")).toBe(true);
    const usage = text.find((e) => e.kind === "usage");
    expect(usage && usage.kind === "usage" && usage.usage.cacheRead).toBe(4);

    vi.stubGlobal("fetch", async () => sseResponse("gemini-tool.sse"));
    const tool = await collect(new GeminiProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    const call = tool.find((e) => e.kind === "tool_call");
    expect(call && call.kind === "tool_call" && call.toolCall.name).toBe("bash");
  });

  it("Gemini records an HTTP JSON error", async () => {
    vi.stubGlobal("fetch", async () => jsonErrorResponse("gemini-http-error.json", 400));
    const events = await collect(new GeminiProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    const error = events.find((e) => e.kind === "error");
    expect(error?.kind === "error" && error.message).toContain("API key not valid");
    expect(events.some((e) => e.kind === "text_delta")).toBe(false);
  });

  it("Gemini records an in-stream SSE error frame", async () => {
    vi.stubGlobal("fetch", async () => sseResponse("gemini-error.sse"));
    const events = await collect(new GeminiProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    const error = events.find((e) => e.kind === "error");
    expect(error?.kind === "error" && error.message).toContain("model is overloaded");
  });

  it("Bedrock event-stream records text, usage, and cache lanes", async () => {
    const events = await collect(bedrockProvider("bedrock-text.eventstream").stream(CALL));
    expect(events.some((e) => e.kind === "text_delta" && e.text === "hello")).toBe(true);
    const usage = events.find((e) => e.kind === "usage");
    expect(usage?.kind === "usage" && usage.usage.cacheRead).toBe(4);
    expect(usage?.kind === "usage" && usage.usage.input).toBe(12);
    expect(usage?.kind === "usage" && usage.usage.output).toBe(2);
    expect(events.some((e) => e.kind === "done" && e.finishReason === "end_turn")).toBe(true);
  });

  it("Bedrock event-stream records a tool call", async () => {
    const events = await collect(bedrockProvider("bedrock-tool.eventstream").stream(CALL));
    const call = events.find((e) => e.kind === "tool_call");
    expect(call?.kind === "tool_call" && call.toolCall.name).toBe("bash");
  });

  it("Bedrock event-stream records an exception frame as an error", async () => {
    const events = await collect(bedrockProvider("bedrock-error.eventstream").stream(CALL));
    const error = events.find((e) => e.kind === "error");
    expect(error?.kind === "error" && error.message).toContain("ThrottlingException");
    expect(events.some((e) => e.kind === "text_delta")).toBe(false);
  });
});

describe("dialect dimension coverage matrix", () => {
  type Dimension = "stream" | "error" | "usage" | "tools" | "cache";
  type Observation = Record<Dimension, boolean>;

  const empty = (): Observation => ({ stream: false, error: false, usage: false, tools: false, cache: false });
  const observeAnthropicEvents = (events: StreamEvent[], seen: Observation): void => {
    if (events.some((e) => e.kind === "text_delta" && e.text === "hello")) seen.stream = true;
    if (events.some((e) => e.kind === "error")) seen.error = true;
    const usage = events.find((e) => e.kind === "usage");
    if (usage?.kind === "usage") {
      seen.usage = usage.usage.input > 0 && usage.usage.output > 0;
      if (usage.usage.cacheRead === 4) seen.cache = true;
    }
    if (events.some((e) => e.kind === "tool_call" && e.toolCall.name === "bash")) seen.tools = true;
  };

  const rows: Array<{ dialect: string; observe: () => Promise<Observation> }> = [
    {
      dialect: "anthropic",
      observe: async () => {
        const seen = empty();
        vi.stubGlobal("fetch", async () => sseResponse("anthropic-text.sse"));
        observeAnthropicEvents(await collect(new AnthropicProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL)), seen);
        vi.stubGlobal("fetch", async () => sseResponse("anthropic-tool.sse"));
        observeAnthropicEvents(await collect(new AnthropicProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL)), seen);
        vi.stubGlobal("fetch", async () => sseResponse("anthropic-error.sse"));
        observeAnthropicEvents(await collect(new AnthropicProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL)), seen);
        return seen;
      },
    },
    {
      dialect: "chat",
      observe: async () => {
        const seen = empty();
        vi.stubGlobal("fetch", async () => sseResponse("chat-text.sse"));
        observeAnthropicEvents(await collect(new OpenAIProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL)), seen);
        vi.stubGlobal("fetch", async () => sseResponse("chat-tool.sse"));
        observeAnthropicEvents(await collect(new OpenAIProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL)), seen);
        vi.stubGlobal("fetch", async () => sseResponse("chat-error.sse"));
        observeAnthropicEvents(await collect(new OpenAIProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL)), seen);
        return seen;
      },
    },
    {
      dialect: "responses",
      observe: async () => {
        const seen = empty();
        const p = () =>
          new OpenAIProvider({
            apiKey: "k",
            apiStyle: "responses",
            maxRetries: 0,
            responsesWebSocket: false,
          });
        vi.stubGlobal("fetch", async () => sseResponse("responses-text.sse"));
        observeAnthropicEvents(await collect(p().stream(CALL)), seen);
        vi.stubGlobal("fetch", async () => sseResponse("responses-tool.sse"));
        observeAnthropicEvents(await collect(p().stream(CALL)), seen);
        vi.stubGlobal("fetch", async () => sseResponse("responses-error.sse"));
        observeAnthropicEvents(await collect(p().stream(CALL)), seen);
        return seen;
      },
    },
    {
      dialect: "gemini",
      observe: async () => {
        const seen = empty();
        vi.stubGlobal("fetch", async () => sseResponse("gemini-text.sse"));
        observeAnthropicEvents(await collect(new GeminiProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL)), seen);
        vi.stubGlobal("fetch", async () => sseResponse("gemini-tool.sse"));
        observeAnthropicEvents(await collect(new GeminiProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL)), seen);
        vi.stubGlobal("fetch", async () => sseResponse("gemini-error.sse"));
        observeAnthropicEvents(await collect(new GeminiProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL)), seen);
        return seen;
      },
    },
    {
      dialect: "bedrock",
      observe: async () => {
        const seen = empty();
        observeAnthropicEvents(await collect(bedrockProvider("bedrock-text.eventstream").stream(CALL)), seen);
        observeAnthropicEvents(await collect(bedrockProvider("bedrock-tool.eventstream").stream(CALL)), seen);
        observeAnthropicEvents(await collect(bedrockProvider("bedrock-error.eventstream").stream(CALL)), seen);
        return seen;
      },
    },
  ];

  it("covers stream, error, usage, tools, and cache for every dialect recording set", async () => {
    const matrix: Record<string, Observation> = {};
    for (const row of rows) matrix[row.dialect] = await row.observe();
    expect(matrix).toEqual({
      anthropic: { stream: true, error: true, usage: true, tools: true, cache: true },
      chat: { stream: true, error: true, usage: true, tools: true, cache: true },
      responses: { stream: true, error: true, usage: true, tools: true, cache: true },
      gemini: { stream: true, error: true, usage: true, tools: true, cache: true },
      bedrock: { stream: true, error: true, usage: true, tools: true, cache: true },
    });
  });
});

function replayHistory(events: StreamEvent[]): StreamChatOptions["messages"] {
  const thinking = events
    .filter((e): e is Extract<StreamEvent, { kind: "thinking_delta" }> => e.kind === "thinking_delta")
    .map((e) => e.text)
    .join("");
  const block = events.find((e): e is Extract<StreamEvent, { kind: "thinking_block" }> => e.kind === "thinking_block");
  const call = events.find((e): e is Extract<StreamEvent, { kind: "tool_call" }> => e.kind === "tool_call");
  if (!call) throw new Error("recorded turn produced no tool call");
  return [
    { role: "user", content: [{ type: "text", text: "go" }] },
    {
      role: "assistant",
      content: [
        {
          type: "reasoning",
          text: thinking,
          ...(block?.signature ? { signature: block.signature } : {}),
          ...(block?.id ? { id: block.id } : {}),
        },
        {
          type: "tool_use",
          id: call.toolCall.id,
          name: call.toolCall.name,
          input: call.toolCall.input,
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolCallId: call.toolCall.id,
          content: "a.txt",
          name: "bash",
        },
      ],
    },
  ];
}

describe("dialect multi-step tool-call recordings", () => {
  it("Anthropic replays the signed thinking block on the following tool turn", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return bodies.length === 1 ? sseResponse("anthropic-think-tool.sse") : sseResponse("anthropic-text.sse");
    });
    const first = await collect(
      new AnthropicProvider({ apiKey: "k", maxRetries: 0 }).stream({
        ...CALL,
        thinkingBudget: 1024,
      }),
    );
    expect(first.some((e) => e.kind === "thinking_block" && e.signature === "sig-think-1")).toBe(true);
    await collect(
      new AnthropicProvider({ apiKey: "k", maxRetries: 0 }).stream({
        ...CALL,
        thinkingBudget: 1024,
        messages: replayHistory(first),
      }),
    );
    expect(bodies[1]).toContain("sig-think-1");
    expect(bodies[1]).toContain("need a listing");
  });

  it("Chat Completions replays reasoning_content on the following tool turn", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return bodies.length === 1 ? sseResponse("chat-think-tool.sse") : sseResponse("chat-text.sse");
    });
    const first = await collect(new OpenAIProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    await collect(
      new OpenAIProvider({ apiKey: "k", maxRetries: 0 }).stream({
        ...CALL,
        messages: replayHistory(first),
      }),
    );
    expect(bodies[1]).toContain("reasoning_content");
    expect(bodies[1]).toContain("need a listing");
  });

  it("Responses replays the encrypted reasoning item on the following tool turn", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return bodies.length === 1 ? sseResponse("responses-think-tool.sse") : sseResponse("responses-text.sse");
    });
    const opts = {
      apiKey: "k",
      apiStyle: "responses" as const,
      maxRetries: 0,
      responsesWebSocket: false,
    };
    const first = await collect(new OpenAIProvider(opts).stream(CALL));
    await collect(
      new OpenAIProvider(opts).stream({
        ...CALL,
        messages: replayHistory(first),
      }),
    );
    expect(bodies[1]).toContain("sig-think-1");
    expect(bodies[1]).toContain("rs_1");
  });

  it("Gemini replays thoughtSignature on the following tool turn", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return bodies.length === 1 ? sseResponse("gemini-think-tool.sse") : sseResponse("gemini-text.sse");
    });
    const first = await collect(new GeminiProvider({ apiKey: "k", maxRetries: 0 }).stream(CALL));
    await collect(
      new GeminiProvider({ apiKey: "k", maxRetries: 0 }).stream({
        ...CALL,
        messages: replayHistory(first),
      }),
    );
    expect(bodies[1]).toContain("sig-think-1");
    expect(bodies[1]).toContain("need a listing");
  });
});
