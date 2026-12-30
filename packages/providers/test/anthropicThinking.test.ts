// Anthropic extended-thinking tests: budget resolution (pure) + request
// shape + thinking_delta streaming (fetch stubbed, no real API calls).

import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider, resolveThinkingBudget } from "../src/anthropic.js";
import { anthropicDefaultMaxTokens, ANTHROPIC_DEFAULT_MAX_TOKENS } from "../src/anthropicBudget.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

describe("resolveThinkingBudget", () => {
  it("prefers an explicit budget over effort", () => {
    expect(resolveThinkingBudget(8000, "low")).toBe(8000);
  });

  it("maps reasoningEffort to a budget when no explicit budget", () => {
    expect(resolveThinkingBudget(undefined, "low")).toBe(4096);
    expect(resolveThinkingBudget(undefined, "medium")).toBe(10_000);
    expect(resolveThinkingBudget(undefined, "high")).toBe(24_000);
  });

  it("returns 0 (off) when nothing is set", () => {
    expect(resolveThinkingBudget(undefined, undefined)).toBe(0);
  });

  it("treats a 0 / negative explicit budget as off", () => {
    expect(resolveThinkingBudget(0, "high")).toBe(0);
    expect(resolveThinkingBudget(-5, "high")).toBe(0);
  });

  it("floors fractional budgets", () => {
    expect(resolveThinkingBudget(4096.9, undefined)).toBe(4096);
  });

  it("uses a modern output ceiling for current Claude models and safe caps for older ones", () => {
    expect(ANTHROPIC_DEFAULT_MAX_TOKENS).toBe(32_000);
    expect(anthropicDefaultMaxTokens("claude-sonnet-4-5")).toBe(32_000);
    expect(anthropicDefaultMaxTokens("claude-opus-4-5")).toBe(32_000);
    expect(anthropicDefaultMaxTokens("claude-3-7-sonnet")).toBe(32_000);
    expect(anthropicDefaultMaxTokens("claude-3-5-sonnet")).toBe(8192);
    expect(anthropicDefaultMaxTokens("claude-3-opus")).toBe(4096);
    expect(anthropicDefaultMaxTokens("claude-2.1")).toBe(4096);
  });
});

/** Build a Response whose body streams the given SSE frames, then closes. */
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

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Canned stream: one thinking block then one text block. */
const THINKING_THEN_TEXT = [
  frame("message_start", {
    type: "message_start",
    message: { usage: { input_tokens: 10 } },
  }),
  frame("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "thinking" },
  }),
  frame("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "Let me " },
  }),
  frame("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "reason." },
  }),
  frame("content_block_stop", { type: "content_block_stop", index: 0 }),
  frame("content_block_start", {
    type: "content_block_start",
    index: 1,
    content_block: { type: "text", text: "" },
  }),
  frame("content_block_delta", {
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "Answer." },
  }),
  frame("content_block_stop", { type: "content_block_stop", index: 1 }),
  frame("message_delta", {
    type: "message_delta",
    usage: { output_tokens: 5 },
    delta: { stop_reason: "end_turn" },
  }),
  frame("message_stop", { type: "message_stop" }),
];

describe("AnthropicProvider extended thinking", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
    const out: StreamEvent[] = [];
    for await (const ev of stream) out.push(ev);
    return out;
  }

  it("enables thinking + interleaved beta header and streams thinking_delta", async () => {
    let captured: { body: Record<string, unknown>; headers: Record<string, string> } | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      captured = {
        body: JSON.parse(init.body as string),
        headers: init.headers as Record<string, string>,
      };
      return sseResponse(THINKING_THEN_TEXT);
    });

    const p = new AnthropicProvider({ apiKey: "test-key" });
    const events = await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        thinkingBudget: 8000,
      }),
    );

    // Request shape
    expect(captured?.body.thinking).toEqual({
      type: "enabled",
      budget_tokens: 8000,
    });
    // max_tokens grew past the budget so the answer has room.
    expect(captured?.body.max_tokens as number).toBeGreaterThan(8000);
    expect(captured?.headers["anthropic-beta"]).toContain("interleaved-thinking-2025-05-14");

    // Streamed events
    const thinking = events.filter((e) => e.kind === "thinking_delta");
    expect(thinking.map((e) => (e as { text: string }).text).join("")).toBe("Let me reason.");
    const text = events.filter((e) => e.kind === "text_delta");
    expect(text.map((e) => (e as { text: string }).text).join("")).toBe("Answer.");
  });

  it("omits thinking + interleaved header when no budget / effort", async () => {
    let captured: { body: Record<string, unknown>; headers: Record<string, string> } | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      captured = {
        body: JSON.parse(init.body as string),
        headers: init.headers as Record<string, string>,
      };
      return sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: { input_tokens: 1 } },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]);
    });

    const p = new AnthropicProvider({ apiKey: "test-key" });
    await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );

    expect(captured?.body.max_tokens).toBe(32_000);
    expect(captured?.body.thinking).toBeUndefined();
    expect(captured?.headers["anthropic-beta"] ?? "").not.toContain("interleaved-thinking");
  });

  it("derives a budget from reasoningEffort alone", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: {} },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]);
    });

    const p = new AnthropicProvider({ apiKey: "test-key" });
    await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        reasoningEffort: "high",
      }),
    );

    expect(body?.thinking).toEqual({ type: "enabled", budget_tokens: 24_000 });
  });

  it("prefers a per-model catalog budget over the shared table", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: {} },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]);
    });

    const p = new AnthropicProvider({ apiKey: "test-key" });
    await collect(
      p.stream({
        model: "claude-opus-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        reasoningEffort: "high",
        // Opus thinks in a bigger range than the shared default (24k).
        reasoningWire: {
          kind: "budget",
          field: "thinking.budget_tokens",
          min: 1024,
          answerHeadroom: 4096,
          budgets: { high: 32_000 },
        },
      }),
    );

    expect(body?.thinking).toEqual({ type: "enabled", budget_tokens: 32_000 });
    expect(body?.max_tokens as number).toBeGreaterThan(32_000);
  });

  it("clamps thinking inside an explicit total output ceiling", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: {} },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]);
    });

    const p = new AnthropicProvider({ apiKey: "test-key" });
    await collect(
      p.stream({
        model: "claude-opus-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        maxTokens: 32_000,
        reasoningEffort: "high",
        reasoningWire: {
          kind: "budget",
          field: "thinking.budget_tokens",
          min: 1024,
          answerHeadroom: 4096,
          budgets: { high: 32_000 },
        },
      }),
    );

    expect(body?.max_tokens).toBe(32_000);
    expect(body?.thinking).toEqual({ type: "enabled", budget_tokens: 27_904 });
  });

  it("uses the model hard output cap when the caller did not set a total ceiling", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: {} },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]);
    });

    const p = new AnthropicProvider({ apiKey: "test-key" });
    await collect(
      p.stream({
        model: "claude-opus-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        maxOutputTokens: 32_000,
        reasoningEffort: "high",
        reasoningWire: {
          kind: "budget",
          field: "thinking.budget_tokens",
          min: 1024,
          answerHeadroom: 4096,
          budgets: { high: 32_000 },
        },
      }),
    );

    expect(body?.max_tokens).toBe(32_000);
    expect(body?.thinking).toEqual({ type: "enabled", budget_tokens: 27_904 });
  });

  it("disables thinking rather than sending a ceiling with no answer room", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: {} },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]);
    });

    const p = new AnthropicProvider({ apiKey: "test-key" });
    await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        maxTokens: 4096,
        thinkingBudget: 24_000,
      }),
    );

    expect(body?.max_tokens).toBe(4096);
    expect(body?.thinking).toBeUndefined();
  });

  it("places runtime_context on an uncached trailing user message, not in system", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: {} },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]);
    });

    const p = new AnthropicProvider({ apiKey: "test-key" });
    await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        systemPrompt: "policy",
        messages: [
          {
            role: "system",
            content: [{ type: "text", text: "<runtime_context>now</runtime_context>" }],
          },
          { role: "user", content: [{ type: "text", text: "ping" }] },
        ],
      }),
    );

    const msgs = body?.messages as Array<{
      role: string;
      content: Array<{ text?: string }>;
    }>;
    expect(msgs).toHaveLength(2);
    expect(msgs[0]!.role).toBe("user");
    expect(msgs[0]!.content[0]!.text).toBe("ping");
    expect(msgs[1]!.role).toBe("user");
    expect(msgs[1]!.content[0]!.text).toContain("<runtime_context>");
    const sys = body?.system as Array<{
      text?: string;
      cache_control?: unknown;
    }>;
    expect(sys).toHaveLength(1);
    expect(sys[0]!.text).toBe("policy");
    expect(sys[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(JSON.stringify(sys)).not.toContain("<runtime_context>");
  });

  it("caches the stable conversation-history prefix (3rd breakpoint), not the volatile tail", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: {} },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]);
    });

    const p = new AnthropicProvider({ apiKey: "test-key" });
    await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "earlier question" }],
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "earlier answer" }],
          },
          // Volatile per-turn context — must stay OUTSIDE the cached prefix.
          {
            role: "system",
            content: [
              {
                type: "text",
                text: "<runtime_context>now: T</runtime_context>",
              },
            ],
          },
          { role: "user", content: [{ type: "text", text: "new question" }] },
        ],
      }),
    );
    const msgs = body?.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    // Budgeted placement caches the stable history (both "earlier question" and
    // "earlier answer") but never the volatile runtime_context or current turn.
    const hasCache = (m: { content: Array<Record<string, unknown>> }) => m.content.some((c) => c.cache_control);
    const cached = msgs.filter(hasCache);
    expect(cached.length).toBeGreaterThanOrEqual(1);
    // The newest stable message (assistant "earlier answer") is cached.
    expect(cached.some((m) => JSON.stringify(m.content).includes("earlier answer"))).toBe(true);
    // The volatile runtime_context is NOT cached. The current user turn may
    // carry the breakpoint that sits immediately before that tail.
    for (const m of cached) {
      expect(JSON.stringify(m.content)).not.toContain("<runtime_context>");
    }
  });
});

describe("AnthropicProvider thinking signatures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
    const out: StreamEvent[] = [];
    for await (const ev of stream) out.push(ev);
    return out;
  }

  it("accumulates signature_delta and seals the block as thinking_block", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: { input_tokens: 1 } },
        }),
        frame("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking" },
        }),
        frame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Reason." },
        }),
        frame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig-part-1" },
        }),
        frame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "-part-2" },
        }),
        frame("content_block_stop", { type: "content_block_stop", index: 0 }),
        frame("message_delta", {
          type: "message_delta",
          usage: { output_tokens: 2 },
          delta: { stop_reason: "end_turn" },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]),
    );

    const p = new AnthropicProvider({ apiKey: "test-key" });
    const events = await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        thinkingBudget: 8000,
      }),
    );

    const seal = events.find((e) => e.kind === "thinking_block") as { kind: "thinking_block"; signature?: string } | undefined;
    expect(seal?.signature).toBe("sig-part-1-part-2");
  });

  it("replays signed reasoning as a thinking block; unsigned stays off the wire", async () => {
    let captured: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      captured = JSON.parse(init.body as string) as Record<string, unknown>;
      return sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: { input_tokens: 1 } },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]);
    });

    const p = new AnthropicProvider({ apiKey: "test-key" });
    await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        thinkingBudget: 8000,
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "signed chain", signature: "abc123" },
              { type: "reasoning", text: "unsigned chain" },
              { type: "text", text: "Answer." },
            ],
          },
        ],
      }),
    );

    const msgs = captured?.messages as Array<{
      role: string;
      content: unknown[];
    }>;
    const assistant = msgs.find((m) => m.role === "assistant")!;
    const thinkingBlocks = (
      assistant.content as Array<{
        type: string;
        thinking?: string;
        signature?: string;
      }>
    ).filter((c) => c.type === "thinking");
    expect(thinkingBlocks).toEqual([{ type: "thinking", thinking: "signed chain", signature: "abc123" }]);
  });

  it("reports a truncated stream when message_stop is missing", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: { input_tokens: 1 } },
        }),
        frame("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
        frame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Answer." },
        }),
        frame("content_block_stop", { type: "content_block_stop", index: 0 }),
      ]),
    );
    const p = new AnthropicProvider({ apiKey: "test-key" });
    const events = await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(events.some((e) => e.kind === "error" && /no message_stop/.test(e.message))).toBe(true);
    expect(events.some((e) => e.kind === "done")).toBe(false);
  });

  it("re-issues the request when the body dies before any event", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      if (calls === 1) {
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
      return sseResponse([
        frame("message_start", {
          type: "message_start",
          message: { usage: { input_tokens: 1 } },
        }),
        frame("message_stop", { type: "message_stop" }),
      ]);
    });
    const p = new AnthropicProvider({ apiKey: "test-key" });
    const events = await collect(
      p.stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(calls).toBe(2);
    expect(events.some((e) => e.kind === "error")).toBe(false);
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });

  it("ends cleanly (no truncation error) when the caller aborts mid-stream", async () => {
    const ac = new AbortController();
    const enc = new TextEncoder();
    let i = 0;
    const frames = [
      frame("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      frame("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Answer." },
      }),
    ];
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < frames.length) {
          controller.enqueue(enc.encode(frames[i]!));
          i++;
        }
        // else: never close — park the read so the caller can abort.
      },
    });
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const p = new AnthropicProvider({ apiKey: "test-key" });
    const events: StreamEvent[] = [];
    for await (const ev of p.stream({
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      signal: ac.signal,
    })) {
      events.push(ev);
      if (ev.kind === "text_delta") ac.abort();
    }
    expect(events.some((e) => e.kind === "error")).toBe(false);
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });
});
