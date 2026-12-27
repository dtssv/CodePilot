import { describe, expect, it } from "vitest";
import { createEventCoalescer } from "../src/eventCoalescer.js";

function harness(windowMs = 16) {
  const batches: number[][] = [];
  let time = 0;
  const timers = new Map<unknown, { fn: () => void; at: number }>();
  let timerSeq = 0;
  const flush = (events: number[]) => batches.push(events);
  const coalescer = createEventCoalescer<number>(
    flush,
    windowMs,
    () => time,
    (fn, ms) => {
      const handle = ++timerSeq;
      timers.set(handle, { fn, at: time + ms });
      return handle;
    },
    (handle) => {
      timers.delete(handle as number);
    },
  );
  const advance = (ms: number) => {
    const target = time + ms;
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > target) break;
      time = next[1].at;
      timers.delete(next[0]);
      next[1].fn();
    }
    time = target;
  };
  return {
    batches,
    coalescer,
    advance,
    setTime: (t: number) => {
      time = t;
    },
  };
}

describe("event coalescer", () => {
  it("flushes a sparse event immediately (no added latency)", () => {
    const { batches, coalescer } = harness();
    coalescer.push(1);
    expect(batches).toEqual([[1]]);
  });

  it("coalesces a burst inside the window into one batch", () => {
    const { batches, coalescer, advance } = harness();
    coalescer.push(1); // immediate — leading edge
    coalescer.push(2);
    coalescer.push(3);
    expect(batches).toEqual([[1]]); // burst not yet flushed
    advance(16);
    expect(batches).toEqual([[1], [2, 3]]);
  });

  it("preserves event order across batches", () => {
    const { batches, coalescer, advance } = harness();
    for (let i = 0; i < 100; i++) {
      coalescer.push(i);
      advance(3);
    }
    advance(16); // flush the trailing remainder
    const flat = batches.flat();
    expect(flat).toEqual(Array.from({ length: 100 }, (_, i) => i));
  });

  it("flushNow empties the queue synchronously for control-flow ordering", () => {
    const { batches, coalescer } = harness();
    coalescer.push(1);
    coalescer.push(2);
    coalescer.flushNow();
    expect(batches).toEqual([[1], [2]]);
    // a flush inside the window re-arms it: the next event joins a batch,
    // it does not leapfrog the just-flushed control flow with a render storm
    coalescer.push(3);
    expect(batches).toEqual([[1], [2]]);
  });

  it("a history-replay-style synchronous burst compresses to few commits", () => {
    const { batches, coalescer, advance } = harness();
    for (let i = 0; i < 2000; i++) coalescer.push(i);
    const commitsBeforeTimer = batches.length;
    advance(16);
    expect(batches.length).toBe(commitsBeforeTimer + 1);
    expect(batches.length).toBeLessThanOrEqual(2);
    expect(batches.flat().length).toBe(2000);
  });

  it("dispose flushes and ignores later pushes", () => {
    const { batches, coalescer } = harness();
    coalescer.push(1);
    coalescer.push(2);
    coalescer.dispose();
    expect(batches.flat()).toEqual([1, 2]);
    coalescer.push(3);
    expect(batches.flat()).toEqual([1, 2]);
  });

  it("after a quiet window the next event is immediate again", () => {
    const { batches, coalescer, advance } = harness();
    coalescer.push(1);
    coalescer.push(2);
    advance(16); // trailing flush of [2]
    expect(batches).toEqual([[1], [2]]);
    advance(20); // quiet beyond the window
    coalescer.push(3);
    expect(batches).toEqual([[1], [2], [3]]);
  });
});

describe("discard", () => {
  it("drops pending events without flushing and stops the coalescer", () => {
    const batches: number[][] = [];
    const t = 0;
    const timers: { fn: () => void; at: number }[] = [];
    const c = createEventCoalescer(
      (events) => batches.push(events.map((e) => e as number)),
      16,
      () => t,
      (fn, ms) => timers.push({ fn, at: t + ms }),
      () => {},
    );
    c.push(1);
    // First event flushes on the leading edge; queue up within the window.
    c.push(2);
    c.push(3);
    c.discard();
    for (const timer of timers.splice(0)) timer.fn();
    expect(batches).toEqual([[1]]);
    c.push(4);
    expect(batches).toEqual([[1]]);
  });
});
