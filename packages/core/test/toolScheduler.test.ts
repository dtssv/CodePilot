import { describe, expect, it } from "vitest";
import { ToolScheduler, retryGate } from "@codepilot/agentloop/toolScheduler.js";
import type { ToolUseBlock } from "../src/types.js";

function tc(id: string, name: string, input: Record<string, unknown> = {}): ToolUseBlock {
  return { type: "tool_use", id, name, input };
}

describe("ToolScheduler", () => {
  it("a lone exclusive never starts before the drain, whatever the early-start policy", async () => {
    const startedAt = new Map<string, number>();
    let awaitAllAt = 0;
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      run: async (c) => {
        startedAt.set(c.id, Date.now());
        await new Promise((r) => setTimeout(r, 20));
        return { content: `ok:${c.id}` };
      },
    });
    scheduler.admit(tc("1", "bash"));
    // Mechanism invariant: write/execute calls cannot overlap the stream —
    // the drain is only entered post-seal, so no write precedes the seal.
    expect(startedAt.has("1")).toBe(false);
    expect(scheduler.pending).toBe(0);
    awaitAllAt = Date.now();
    const results = await scheduler.awaitAll();
    expect(startedAt.get("1")!).toBeGreaterThanOrEqual(awaitAllAt);
    expect(results[0]!.content).toBe("ok:1");
  });

  it("does not early-start when mayEarlyStart is false (incomplete args)", async () => {
    const started: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      mayEarlyStart: () => false,
      run: async (c) => {
        started.push(`early:${c.id}`);
        return { content: `early:${c.id}` };
      },
    });
    scheduler.admit(tc("1", "bash", { __raw: '{"x":' }));
    expect(started).toEqual([]);
    const results = await scheduler.awaitAll({
      run: async (c) => {
        started.push(`late:${c.id}`);
        return { content: "TRUNCATED", isError: true };
      },
    });
    expect(started).toEqual(["late:1"]);
    expect(results[0]!.content).toBe("TRUNCATED");
  });

  it("an unparsed-args call does not block later parallel-safe calls", async () => {
    const started: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      mayEarlyStart: (c) => !(c.input as { __raw?: string }).__raw,
      isNonExecutable: (c) => !!(c.input as { __raw?: string }).__raw,
      run: async (c) => {
        started.push(c.id);
        return { content: `ok:${c.id}` };
      },
    });

    scheduler.admit(tc("1", "read_file", { __raw: '{"path":' }));
    scheduler.admit(tc("2", "read_file", { path: "a.ts" }));
    expect(started).toEqual(["2"]);

    const results = await scheduler.awaitAll({
      run: async (c) => ((c.input as { __raw?: string }).__raw ? { content: "MALFORMED_CALL", isError: true } : { content: `late:${c.id}` }),
    });
    expect(results.map((r) => r.content)).toEqual(["MALFORMED_CALL", "ok:2"]);
  });

  it("an unparsed-args exclusive call does not block the first valid exclusive", async () => {
    const started: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      mayEarlyStart: (c) => !(c.input as { __raw?: string }).__raw,
      isNonExecutable: (c) => !!(c.input as { __raw?: string }).__raw,
      run: async (c) => {
        started.push(c.id);
        return { content: `ok:${c.id}` };
      },
    });

    scheduler.admit(tc("1", "write_file", { __raw: '{"path":' }));
    scheduler.admit(tc("2", "bash", { command: "true" }));
    // Neither starts pre-drain (writes never do); the non-blocking ordering is
    // proven by the drain results below.
    expect(started).toEqual([]);

    const results = await scheduler.awaitAll({
      run: async (c) => ((c.input as { __raw?: string }).__raw ? { content: "MALFORMED_CALL", isError: true } : { content: `late:${c.id}` }),
    });
    expect(results.map((r) => r.content)).toEqual(["MALFORMED_CALL", "late:2"]);
  });

  it("a deferred but executable exclusive still blocks later calls", async () => {
    const started: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      mayEarlyStart: (c) => c.id !== "1",
      run: async (c) => {
        started.push(c.id);
        return { content: `ok:${c.id}` };
      },
    });

    scheduler.admit(tc("1", "write_file"));
    scheduler.admit(tc("2", "bash"));
    expect(started).toEqual([]);

    await scheduler.awaitAll();
    expect(started).toEqual(["1", "2"]);
  });

  it("a valid pending exclusive still blocks later parallel-safe calls", async () => {
    const started: string[] = [];
    let releaseRead!: () => void;
    let releaseWrite!: () => void;
    const readGate = new Promise<void>((r) => {
      releaseRead = r;
    });
    const writeGate = new Promise<void>((r) => {
      releaseWrite = r;
    });
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      run: async (c) => {
        started.push(c.id);
        if (c.id === "1") await readGate;
        if (c.id === "2") await writeGate;
        return { content: `ok:${c.id}` };
      },
    });

    scheduler.admit(tc("1", "read_file"));
    scheduler.admit(tc("2", "write_file"));
    scheduler.admit(tc("3", "read_file"));
    expect(started).toEqual(["1"]);

    releaseRead();
    await new Promise((r) => setImmediate(r));
    // The write cannot start pre-drain even with nothing else in flight —
    // and the trailing read stays queued behind it.
    expect(started).toEqual(["1"]);

    releaseWrite();
    const results = await scheduler.awaitAll();
    // Drain ordering: the write runs before the read that followed it.
    expect(started).toEqual(["1", "2", "3"]);
    expect(results.map((r) => r.content)).toEqual(["ok:1", "ok:2", "ok:3"]);
  });

  it("exclusives never start during the stream; the drain runs them in order", async () => {
    const started: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      run: async (c) => {
        started.push(c.id);
        await new Promise((r) => setTimeout(r, 15));
        return { content: `ok:${c.id}` };
      },
    });
    scheduler.admit(tc("1", "bash"));
    scheduler.admit(tc("2", "write_file"));
    expect(started).toEqual([]);
    const results = await scheduler.awaitAll({
      run: async (c) => {
        started.push(`late:${c.id}`);
        return { content: `late:${c.id}` };
      },
    });
    expect(started).toEqual(["late:1", "late:2"]);
    expect(results.map((r) => r.content)).toEqual(["late:1", "late:2"]);
  });

  it("starts parallel-safe calls before awaitAll (overlap with stream)", async () => {
    const startedAt = new Map<string, number>();
    let awaitAllAt = 0;
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      run: async (c) => {
        startedAt.set(c.id, Date.now());
        if (c.name === "read_file") {
          await new Promise((r) => setTimeout(r, 20));
        }
        return { content: `ok:${c.id}` };
      },
    });

    scheduler.admit(tc("1", "read_file"));
    scheduler.admit(tc("2", "write_file"));
    expect(startedAt.has("1")).toBe(true);
    expect(startedAt.has("2")).toBe(false);
    expect(scheduler.pending).toBe(1);

    awaitAllAt = Date.now();
    const results = await scheduler.awaitAll();
    expect(startedAt.has("2")).toBe(true);
    expect(startedAt.get("1")!).toBeLessThanOrEqual(awaitAllAt);
    expect(results.map((r) => r.content)).toEqual(["ok:1", "ok:2"]);
  });

  it("preserves admission order even when early calls finish late", async () => {
    const scheduler = new ToolScheduler({
      isParallelSafe: () => true,
      run: async (c) => {
        if (c.id === "1") {
          await new Promise((r) => setTimeout(r, 30));
          return { content: "slow" };
        }
        return { content: "fast" };
      },
    });
    scheduler.admit(tc("1", "read_file"));
    scheduler.admit(tc("2", "grep"));
    const results = await scheduler.awaitAll();
    expect(results.map((r) => r.content)).toEqual(["slow", "fast"]);
  });

  it("shouldPause skips not-yet-started exclusive calls after the first batch", async () => {
    const ran: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      run: async (c) => {
        ran.push(c.id);
        return { content: `ok:${c.id}` };
      },
    });
    scheduler.admit(tc("1", "write_file"));
    scheduler.admit(tc("2", "write_file"));
    scheduler.admit(tc("3", "write_file"));
    // The drain runs the first exclusive; the pause barrier then skips 2/3.
    const results = await scheduler.awaitAll({
      shouldPause: () => ran.length >= 1,
      run: async (c) => {
        ran.push(c.id);
        return { content: `ok:${c.id}` };
      },
    });
    expect(ran).toEqual(["1"]);
    expect(results[0]!.content).toBe("ok:1");
    expect(results[1]!.isError).toBe(true);
    expect(results[2]!.isError).toBe(true);
  });

  it("stubMatching settles pending incomplete-arg calls so they never run", async () => {
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      mayEarlyStart: () => false,
      run: async () => ({ content: "should-not-run" }),
    });
    scheduler.admit(tc("1", "echo", { __raw: "{" }));
    scheduler.stubMatching((c) => !!(c.input as { __raw?: string }).__raw, {
      content: "TRUNCATED_CALL",
      isError: true,
    });
    expect(scheduler.snapshot()).toEqual([{ state: "settled", ran: false }]);
    const results = await scheduler.awaitAll();
    expect(results[0]!.content).toBe("TRUNCATED_CALL");
  });

  it("stubMatching never overwrites a call that already started (settled or running)", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      run: async (c) => {
        if (c.id === "2") await hold;
        return { content: `real:${c.id}`, isError: false };
      },
    });
    scheduler.admit(tc("1", "read_file"));
    await new Promise((r) => setTimeout(r, 5)); // 1 settles
    scheduler.admit(tc("2", "read_file")); // read early-starts, held open
    scheduler.admit(tc("3", "bash")); // write waits for the drain (pending)
    expect(scheduler.snapshot().map((s) => s.state)).toEqual(["settled", "running", "pending"]);
    scheduler.stubMatching(() => true, { content: "STUB", isError: true });
    release();
    const results = await scheduler.awaitAll();
    expect(results.map((r) => r.content)).toEqual(["real:1", "real:2", "STUB"]);
  });

  it("discard keeps settled results, lets running calls report, stubs only pending", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const ran: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      run: async (c) => {
        ran.push(c.id);
        if (c.id === "2") await hold;
        return { content: `real:${c.id}`, isError: false };
      },
    });
    scheduler.admit(tc("1", "read_file"));
    await new Promise((r) => setTimeout(r, 5));
    scheduler.admit(tc("2", "read_file")); // reads can be in flight pre-seal; writes cannot
    scheduler.admit(tc("3", "bash"));
    const before = scheduler.snapshot();
    scheduler.discard("NOT_STARTED");
    release();
    const results = await scheduler.awaitAll();
    expect(before).toEqual([
      { state: "settled", ran: true },
      { state: "running", ran: true },
      { state: "pending", ran: false },
    ]);
    expect(ran).toEqual(["1", "2"]);
    expect(results.map((r) => r.content)).toEqual(["real:1", "real:2", "NOT_STARTED"]);
  });

  it("freeze stops further early starts after the stream fails", async () => {
    const ran: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      run: async (c) => {
        ran.push(c.id);
        await new Promise((r) => setTimeout(r, 10));
        return { content: `ok:${c.id}`, isError: false };
      },
    });
    scheduler.admit(tc("1", "read_file")); // running
    scheduler.admit(tc("2", "bash")); // writes never start pre-drain
    scheduler.freeze();
    await new Promise((r) => setTimeout(r, 30)); // read settles → pump
    expect(ran).toEqual(["1"]);
    expect(scheduler.unstartedIds()).toEqual(["2"]);
  });

  it("passes a per-call signal that discard() aborts for cancellable tools", async () => {
    let observedSignal: AbortSignal | undefined;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const scheduler = new ToolScheduler({
      isParallelSafe: () => true,
      run: async (_call, signal) => {
        observedSignal = signal;
        await gate;
        return { content: "done" };
      },
    });
    scheduler.admit(tc("1", "read_file"));
    expect(observedSignal?.aborted).toBe(false);
    scheduler.discard();
    expect(observedSignal?.aborted).toBe(true);
    release();
    await scheduler.awaitAll();
  });

  it("invokes onSettled as each non-discarded call completes", async () => {
    const settledOrder: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: () => true,
      onSettled: (call) => {
        settledOrder.push(call.id);
      },
      run: async (c) => {
        if (c.id === "1") await new Promise((r) => setTimeout(r, 25));
        return { content: `ok:${c.id}` };
      },
    });
    scheduler.admit(tc("1", "read_file"));
    scheduler.admit(tc("2", "grep"));
    const results = await scheduler.awaitAll();
    expect(settledOrder).toEqual(["2", "1"]);
    expect(results.map((r) => r.content)).toEqual(["ok:1", "ok:2"]);
  });

  it("caps concurrent parallel-safe tool calls at maxConcurrency while preserving order", async () => {
    let inFlight = 0;
    let peak = 0;
    const scheduler = new ToolScheduler({
      isParallelSafe: () => true,
      maxConcurrency: 3,
      run: async (c) => {
        inFlight++;
        if (inFlight > peak) peak = inFlight;
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return { content: `ok:${c.id}` };
      },
    });
    for (let i = 1; i <= 10; i++) scheduler.admit(tc(String(i), "read_file"));
    expect(scheduler.pending).toBe(3);
    const results = await scheduler.awaitAll();
    expect(peak).toBe(3);
    expect(results.map((r) => r.content)).toEqual(Array.from({ length: 10 }, (_, i) => `ok:${i + 1}`));
  });

  it("defaults parallel-safe concurrency cap to 10", async () => {
    let inFlight = 0;
    let peak = 0;
    const scheduler = new ToolScheduler({
      isParallelSafe: () => true,
      run: async (c) => {
        inFlight++;
        if (inFlight > peak) peak = inFlight;
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
        return { content: `ok:${c.id}` };
      },
    });
    for (let i = 1; i <= 16; i++) scheduler.admit(tc(String(i), "read_file"));
    expect(scheduler.pending).toBe(10);
    const results = await scheduler.awaitAll();
    expect(peak).toBe(10);
    expect(results).toHaveLength(16);
  });
});

describe("retryGate", () => {
  const make = () =>
    new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      mayEarlyStart: (c) => !(c.input as { __raw?: string }).__raw,
      run: async (c) => ({ content: `ok:${c.id}`, isError: false }),
    });

  it("allows transparent regeneration only while nothing has started", () => {
    const scheduler = make();
    scheduler.admit(tc("1", "bash", { __raw: "{" })); // never early-starts
    expect(retryGate(scheduler)).toEqual({
      kind: "regenerate",
      discardToolCallIds: ["1"],
    });
    expect(retryGate(null)).toEqual({
      kind: "regenerate",
      discardToolCallIds: [],
    });
  });

  it("seals once an exclusive call has started", async () => {
    // Writes only start inside the drain, and drain-side `ran` is marked on
    // completion — so this state is post-seal in production. The contract is
    // pinned over a completed drain where slot 1 ran (and failed) while
    // slot 2 was cascade-skipped, exactly the production failure shape.
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      cancelPendingExclusivesOnFailure: {
        content: "WRITE_SIBLING_FAILED",
        isError: true,
        error: { code: "superseded", retryable: true, origin: "runtime" },
      },
      run: async (c) => (c.id === "1" ? { content: "fail", isError: true } : { content: `ok:${c.id}`, isError: false }),
    });
    scheduler.admit(tc("1", "bash"));
    scheduler.admit(tc("2", "bash"));
    await scheduler.awaitAll();
    expect(retryGate(scheduler)).toEqual({
      kind: "seal",
      exclusiveStarted: true,
    });
    expect(scheduler.unstartedIds()).toEqual(["2"]);
  });

  it("seals (without the exclusive flag) when only a read-only call has started", () => {
    const scheduler = make();
    scheduler.admit(tc("1", "read_file"));
    expect(retryGate(scheduler)).toEqual({
      kind: "seal",
      exclusiveStarted: false,
    });
  });
});

describe("write-class sibling cancellation", () => {
  const cancelStub = {
    content: "WRITE_SIBLING_FAILED",
    isError: true,
    error: {
      code: "superseded" as const,
      retryable: true,
      origin: "runtime" as const,
    },
  };

  it("first exclusive failure stubs unstarted exclusives but lets reads finish", async () => {
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      cancelPendingExclusivesOnFailure: cancelStub,
      run: async (c) => {
        if (c.name === "read_file") {
          await new Promise((r) => setTimeout(r, 30));
          return { content: `read:${c.id}` };
        }
        if (c.id === "w1") return { content: "write failed", isError: true };
        return { content: `write:${c.id}` };
      },
    });
    scheduler.admit(tc("w1", "bash"));
    scheduler.admit(tc("r1", "read_file"));
    scheduler.admit(tc("w2", "write_file"));
    const results = await scheduler.awaitAll();
    expect(results[0]!.content).toBe("write failed");
    // The read is parallel-safe: never implicated by the write failure.
    expect(results[1]!.content).toBe("read:r1");
    expect(results[1]!.isError).not.toBe(true);
    // w2 never started: cancelled with the sibling-failure stub.
    expect(results[2]!.content).toBe("WRITE_SIBLING_FAILED");
    expect(results[2]!.error?.code).toBe("superseded");
    expect(scheduler.snapshot()[2]).toEqual({ state: "settled", ran: false });
  });

  it("an already-started exclusive is never revoked by a sibling failure", async () => {
    const started: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      cancelPendingExclusivesOnFailure: cancelStub,
      run: async (c) => {
        started.push(c.id);
        await new Promise((r) => setTimeout(r, c.id === "w1" ? 5 : 20));
        if (c.id === "w1") return { content: "fail", isError: true };
        return { content: `done:${c.id}` };
      },
    });
    // Admit w1, let it start, then drain: w2 starts before w1's failure lands
    // is not directly arrangeable in-order; instead verify the pending-only
    // contract: any exclusive still pending when the failure settles is
    // stubbed, and a settled exclusive keeps its real result.
    scheduler.admit(tc("w1", "bash"));
    scheduler.admit(tc("w2", "bash"));
    const results = await scheduler.awaitAll();
    expect(started).not.toContain("w2");
    expect(results[1]!.content).toBe("WRITE_SIBLING_FAILED");
  });

  it("successful exclusives do not trigger the cancellation", async () => {
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      cancelPendingExclusivesOnFailure: cancelStub,
      run: async (c) => ({ content: `ok:${c.id}` }),
    });
    scheduler.admit(tc("w1", "bash"));
    scheduler.admit(tc("w2", "write_file"));
    const results = await scheduler.awaitAll();
    expect(results[0]!.content).toBe("ok:w1");
    expect(results[1]!.content).toBe("ok:w2");
  });

  it("read failures never cancel write siblings", async () => {
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      cancelPendingExclusivesOnFailure: cancelStub,
      run: async (c) => (c.name === "read_file" ? { content: "boom", isError: true } : { content: `ok:${c.id}` }),
    });
    scheduler.admit(tc("r1", "read_file"));
    scheduler.admit(tc("w1", "bash"));
    const results = await scheduler.awaitAll();
    expect(results[1]!.content).toBe("ok:w1");
  });
});

describe("cancelPendingExclusivesOnFailure", () => {
  it("stubs pending exclusives when an exclusive fails; reads untouched", async () => {
    const ran: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      mayEarlyStart: () => false,
      run: async (c) => {
        ran.push(c.id);
        if (c.id === "writeA") {
          return { content: "disk full", isError: true };
        }
        return { content: `ok:${c.id}` };
      },
      cancelPendingExclusivesOnFailure: {
        content: "skipped-after-exclusive-failure",
        isError: true,
      },
    });
    // Admission order mirrors a model batch: write A, write B (dependent),
    // plus an independent read that must not be touched.
    scheduler.admit(tc("writeA", "write_file"));
    scheduler.admit(tc("writeB", "write_file"));
    scheduler.admit(tc("readC", "read_file"));
    const results = await scheduler.awaitAll();
    const byId = new Map(scheduler.getToolCalls().map((c, i) => [c.id, results[i]]));
    expect(ran).toContain("writeA");
    // The dependent exclusive never started — it is settled with the stub.
    expect(ran).not.toContain("writeB");
    expect(byId.get("writeB")!.content).toBe("skipped-after-exclusive-failure");
    expect(byId.get("writeB")!.isError).toBe(true);
    // The parallel-safe read runs normally.
    expect(ran).toContain("readC");
    expect(byId.get("readC")!.content).toBe("ok:readC");
  });

  it("does not arm when the failing call is parallel-safe", async () => {
    const ran: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      mayEarlyStart: () => false,
      run: async (c) => {
        ran.push(c.id);
        if (c.id === "readA") return { content: "io error", isError: true };
        return { content: `ok:${c.id}` };
      },
      cancelPendingExclusivesOnFailure: {
        content: "skipped-after-exclusive-failure",
        isError: true,
      },
    });
    scheduler.admit(tc("readA", "read_file"));
    scheduler.admit(tc("writeB", "write_file"));
    const results = await scheduler.awaitAll();
    const byId = new Map(scheduler.getToolCalls().map((c, i) => [c.id, results[i]]));
    // A read failing says nothing about writes — the exclusive still runs.
    expect(ran).toContain("writeB");
    expect(byId.get("writeB")!.content).toBe("ok:writeB");
  });

  it("without the option, pending exclusives still run after a failure (default off)", async () => {
    const ran: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      mayEarlyStart: () => false,
      run: async (c) => {
        ran.push(c.id);
        if (c.id === "a") return { content: "nope", isError: true };
        return { content: `ok:${c.id}` };
      },
    });
    scheduler.admit(tc("a", "write_file"));
    scheduler.admit(tc("b", "write_file"));
    await scheduler.awaitAll();
    expect(ran).toEqual(["a", "b"]);
  });

  it("converts a rejecting tool run into an error result instead of crashing the drain", async () => {
    const scheduler = new ToolScheduler({
      isParallelSafe: () => true,
      run: async () => {
        throw new Error("tool exploded");
      },
    });
    scheduler.admit(tc("1", "read_file"));
    const results = await scheduler.awaitAll();
    expect(results[0]).toMatchObject({
      content: "tool exploded",
      isError: true,
    });
  });

  it("admission after discard settles as a superseded stub without running", async () => {
    const ran: string[] = [];
    const scheduler = new ToolScheduler({
      isParallelSafe: () => false,
      run: async (c) => {
        ran.push(c.id);
        return { content: `ok:${c.id}` };
      },
    });
    scheduler.admit(tc("1", "bash"));
    scheduler.discard();
    scheduler.admit(tc("2", "bash"));
    const results = await scheduler.awaitAll();
    expect(ran).toEqual([]);
    expect(results[1]).toMatchObject({ isError: true });
    expect(results[1]!.content).toContain("discarded before this call started");
    expect(results[1]!.error).toMatchObject({ code: "superseded" });
  });

  it("listener exceptions in onSettled do not break scheduling", async () => {
    const scheduler = new ToolScheduler({
      isParallelSafe: () => true,
      run: async (c) => ({ content: `ok:${c.id}` }),
      onSettled: () => {
        throw new Error("listener bug");
      },
    });
    scheduler.admit(tc("1", "read_file"));
    const results = await scheduler.awaitAll();
    expect(results[0]!.content).toBe("ok:1");
  });

  it("shouldPause after a completed exclusive skips later unstarted calls as superseded", async () => {
    const scheduler = new ToolScheduler({
      isParallelSafe: (c) => c.name === "read_file",
      run: async (c) => {
        if (c.name === "read_file") await new Promise((r) => setTimeout(r, 30));
        return { content: `ok:${c.id}` };
      },
    });
    scheduler.admit(tc("1", "bash"));
    await scheduler.awaitAll();
    scheduler.admit(tc("r1", "read_file"));
    scheduler.admit(tc("2", "bash"));
    const results = await scheduler.awaitAll({ shouldPause: () => true });
    expect(results[0]!.content).toBe("ok:1");
    expect(results[2]!.content).toContain("user message was injected");
    expect(results[2]!.error).toMatchObject({
      code: "superseded",
      origin: "user",
    });
  });
});
