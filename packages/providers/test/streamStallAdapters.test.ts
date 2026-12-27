// Adapter-level stall wiring: the idle watchdog configured on a provider
// reaches parseSse, a silent stream surfaces as a transient stall error, and
// the body-retry machinery treats it as retryable.

import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/anthropic.js";
import { isTransientError } from "../src/failure.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

const enc = new TextEncoder();

/** A response whose SSE body delivers `frames` then goes silent forever. */
function stalledResponse(frames: string[]): Response {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(enc.encode(frames[i]!));
        i++;
      }
      // No close() — the stream hangs open with no further bytes, the exact
      // shape of a half-open TCP connection or a stalled gateway.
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

async function drainCollect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

describe("provider stall wiring", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a stalled stream surfaces as a transient-classified error, not a hang", async () => {
    const provider = new AnthropicProvider({
      apiKey: "test",
      // Tiny budget so the test does not wait 90s; zero retries so the error
      // surfaces immediately rather than after backoff loops.
      streamIdleTimeoutMs: 60,
      maxRetries: 1,
      // The adapter captures fetch at construction — inject, don't stubGlobal.
      fetch: (async () =>
        stalledResponse([
          frame("message_start", {
            type: "message_start",
            message: { usage: { input_tokens: 1 } },
          }),
          // Then silence — mid-stream, before any content.
        ])) as typeof fetch,
    });
    const events = await drainCollect(
      provider.stream({
        model: "claude-test",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    const errors = events.filter((e) => e.kind === "error");
    expect(errors.length).toBeGreaterThan(0);
    const message = errors[0]!.kind === "error" ? errors[0]!.message : "";
    expect(message).toMatch(/stalled/i);
    // The whole point: the retry/failover machinery must see this as transient.
    expect(isTransientError(message)).toBe(true);
  }, 10_000);

  it("a healthy stream is unaffected by the watchdog", async () => {
    const frames = [
      frame("message_start", {
        type: "message_start",
        message: { usage: { input_tokens: 10 } },
      }),
      frame("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      frame("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "ok" },
      }),
      frame("content_block_stop", { type: "content_block_stop", index: 0 }),
      frame("message_delta", {
        type: "message_delta",
        usage: { output_tokens: 1 },
        delta: { stop_reason: "end_turn" },
      }),
      frame("message_stop", { type: "message_stop" }),
    ];
    const provider = new AnthropicProvider({
      apiKey: "test",
      streamIdleTimeoutMs: 500,
      fetch: (async () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (frames.length > 0) controller.enqueue(enc.encode(frames.shift()!));
            else controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch,
    });
    const events = await drainCollect(
      provider.stream({
        model: "claude-test",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(events.some((e) => e.kind === "done")).toBe(true);
    expect(events.filter((e) => e.kind === "error")).toHaveLength(0);
  });
});
