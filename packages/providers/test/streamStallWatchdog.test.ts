// Provider stream idle watchdog: a silent stream is a transient stall, not a
// forever-parked session. Frame arrival resets the budget.

import { describe, expect, it } from "vitest";
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, parseSse, StreamStallError } from "../src/sse.js";

function controllableStream(): {
  stream: ReadableStream<Uint8Array>;
  push(chunk: string): void;
  close(): void;
} {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const enc = new TextEncoder();
  return {
    stream,
    push(chunk: string) {
      controller?.enqueue(enc.encode(chunk));
    },
    close() {
      controller?.close();
    },
  };
}

async function collect(stream: ReadableStream<Uint8Array>, opts?: { idleTimeoutMs?: number }) {
  const out: string[] = [];
  for await (const frame of parseSse(stream, undefined, opts)) out.push(frame.data);
  return out;
}

describe("stream stall watchdog", () => {
  it("throws StreamStallError when the stream goes silent past the idle budget", async () => {
    const { stream, push } = controllableStream();
    push("data: hello\n\n");
    const result = collect(stream, { idleTimeoutMs: 80 });
    // First frame is delivered, then silence trips the watchdog.
    await expect(result).rejects.toBeInstanceOf(StreamStallError);
  });

  it("resets the budget on every chunk — a slow steady drip never stalls", async () => {
    const { stream, push, close } = controllableStream();
    const result = (async () => {
      const out: string[] = [];
      for await (const frame of parseSse(stream, undefined, {
        idleTimeoutMs: 120,
      }))
        out.push(frame.data);
      return out;
    })();
    // Drip one frame every ~60ms — each arrival resets the 120ms budget.
    for (let i = 0; i < 4; i++) {
      push(`data: frame-${i}\n\n`);
      await new Promise((r) => setTimeout(r, 60));
    }
    close();
    expect(await result).toEqual(["frame-0", "frame-1", "frame-2", "frame-3"]);
  });

  it("runs without a watchdog when the option is undefined (parser default)", async () => {
    const { stream, push, close } = controllableStream();
    push("data: x\n\n");
    close();
    // No idleTimeoutMs — no watchdog machinery engaged, stream completes.
    expect(await collect(stream)).toEqual(["x"]);
  });

  it("default idle budget is generous enough for first-token latency", () => {
    expect(DEFAULT_STREAM_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  });

  it("error message names the budget for diagnosis", async () => {
    const { stream } = controllableStream();
    try {
      await collect(stream, { idleTimeoutMs: 50 });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toMatch(/50ms/);
    }
  });
});
