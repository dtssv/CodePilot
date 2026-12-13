// The stall watchdog anchors to progress, not bytes: SSE comments and ping
// events keep a pipe warm but carry no response, so a stream dripping only
// keep-alives must still stall — the gateway-ping hang is a true stall even
// though bytes never stop arriving.

import { describe, expect, it } from "vitest";

import { parseSse, StreamStallError } from "@codepilot/providers/sse.js";

/** Emits `chunks` on an interval forever — a pipe that never closes and
 * never goes byte-silent. */
function dripStream(chunks: string[], intervalMs = 15): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[i % chunks.length]!;
      i++;
      setTimeout(() => {
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          /* consumer gone */
        }
      }, intervalMs);
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>, idleTimeoutMs: number) {
  const frames: { event: string; data: string }[] = [];
  let error: unknown;
  try {
    for await (const f of parseSse(stream, undefined, { idleTimeoutMs })) {
      frames.push(f);
      // Break only on real content — keep-alive frames must not end the
      // collection early and mask the stall they fail to prevent.
      if (f.event !== "ping" && frames.length > 6) break;
    }
  } catch (err) {
    error = err;
  }
  return { frames, error };
}

describe("stall watchdog progress semantics", () => {
  it("ping events do not extend the deadline", async () => {
    const { error } = await collect(dripStream(["event: ping\ndata: {}\n\n"]), 90);
    expect(error).toBeInstanceOf(StreamStallError);
    expect((error as Error).message).toContain("no progress frames");
  });

  it("SSE comments do not extend the deadline", async () => {
    const { error } = await collect(dripStream([": keep-alive\n\n"]), 90);
    expect(error).toBeInstanceOf(StreamStallError);
  });

  it("data frames extend the deadline — content drip never stalls", async () => {
    const { frames, error } = await collect(dripStream(["data: token\n\n"]), 90);
    expect(error).toBeUndefined();
    expect(frames.length).toBeGreaterThan(2);
  });

  it("a ping-then-content stream progresses on the content", async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(enc.encode("event: ping\ndata: {}\n\n"));
        await new Promise((r) => setTimeout(r, 30));
        controller.enqueue(enc.encode("data: real\n\n"));
        await new Promise((r) => setTimeout(r, 10));
        controller.close();
      },
    });
    const frames: string[] = [];
    for await (const f of parseSse(stream, undefined, { idleTimeoutMs: 90 })) {
      frames.push(f.data);
    }
    expect(frames).toContain("real");
  });
});
