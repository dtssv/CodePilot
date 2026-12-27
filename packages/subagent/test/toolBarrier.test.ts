// Read/write concurrency barrier for in-turn tool execution: reads
// parallelize, writes/execute run exclusively, results stay in the model's
// original call order, and an unknown permission is fail-closed (serial).

import { describe, expect, it } from "vitest";
import { runToolsWithBarrier, isParallelSafeTool } from "@codepilot/agentloop/agent.js";
import type { ToolExecResult } from "@codepilot/agentloop/agentTools.js";

type Call = { id: string; parallel: boolean };

/** A run() that records concurrency: it reports the max number of calls that
 * were ever in flight simultaneously, and the completion order. */
function makeRunner() {
  let inFlight = 0;
  let maxInFlight = 0;
  const started: string[] = [];
  const settled: string[] = [];
  const run = async (c: Call): Promise<ToolExecResult> => {
    started.push(c.id);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    // Yield across a few microtasks so genuinely concurrent calls overlap.
    await Promise.resolve();
    await Promise.resolve();
    inFlight--;
    settled.push(c.id);
    return { content: c.id };
  };
  return {
    run,
    get maxInFlight() {
      return maxInFlight;
    },
    started,
    settled,
  };
}

describe("isParallelSafeTool", () => {
  it("treats read and network as parallel-safe", () => {
    expect(isParallelSafeTool("read")).toBe(true);
    expect(isParallelSafeTool("network")).toBe(true);
  });
  it("treats write and execute as NOT parallel-safe", () => {
    expect(isParallelSafeTool("write")).toBe(false);
    expect(isParallelSafeTool("execute")).toBe(false);
  });
  it("is fail-closed for an unknown permission", () => {
    expect(isParallelSafeTool(undefined)).toBe(false);
  });
});

describe("bash schedule predicates", () => {
  it("overlaps only proven read-only commands", async () => {
    const { bashTool } = await import("@codepilot/tools/bash.js");
    expect(bashTool.mayOverlap?.({ command: "git status" })).toBe(true);
    expect(bashTool.hasSideEffects?.({ command: "git status" })).toBe(false);
    expect(bashTool.mayOverlap?.({ command: "git diff --stat" })).toBe(true);
    expect(bashTool.mayOverlap?.({ command: "rm -rf /" })).toBe(false);
    expect(bashTool.hasSideEffects?.({ command: "rm -rf /" })).toBe(true);
    expect(bashTool.mayOverlap?.({ command: "npm install" })).toBe(false);
    expect(bashTool.hasSideEffects?.({ command: "npm install" })).toBe(true);
  });
});

describe("runToolsWithBarrier", () => {
  it("runs a batch of adjacent read-only calls concurrently", async () => {
    const calls: Call[] = [
      { id: "r1", parallel: true },
      { id: "r2", parallel: true },
      { id: "r3", parallel: true },
    ];
    const r = makeRunner();
    const out = await runToolsWithBarrier(calls, (c) => c.parallel, r.run);
    expect(out.map((o) => o.content)).toEqual(["r1", "r2", "r3"]);
    // All three were in flight at once.
    expect(r.maxInFlight).toBe(3);
  });

  it("serializes a write so nothing else runs while it is in flight", async () => {
    const calls: Call[] = [{ id: "w1", parallel: false }];
    const r = makeRunner();
    await runToolsWithBarrier(calls, (c) => c.parallel, r.run);
    expect(r.maxInFlight).toBe(1);
  });

  it("never overlaps two writes to the same resource", async () => {
    const calls: Call[] = [
      { id: "w1", parallel: false },
      { id: "w2", parallel: false },
    ];
    const r = makeRunner();
    await runToolsWithBarrier(calls, (c) => c.parallel, r.run);
    // Exclusive: at most one write in flight at any moment — no clobber race.
    expect(r.maxInFlight).toBe(1);
    // And they ran strictly in order.
    expect(r.settled).toEqual(["w1", "w2"]);
  });

  it("parallelizes reads but breaks the batch at a write (read, read | write | read)", async () => {
    const calls: Call[] = [
      { id: "r1", parallel: true },
      { id: "r2", parallel: true },
      { id: "w1", parallel: false },
      { id: "r3", parallel: true },
    ];
    const r = makeRunner();
    const out = await runToolsWithBarrier(calls, (c) => c.parallel, r.run);
    // Results preserve the model's original order regardless of concurrency.
    expect(out.map((o) => o.content)).toEqual(["r1", "r2", "w1", "r3"]);
    // The write never overlapped a read: the first batch (r1,r2) reaches 2, but
    // w1 runs alone, and r3 runs after w1 settles — so 2 is the global max.
    expect(r.maxInFlight).toBe(2);
    // The write started only after the first read batch fully settled, and r3
    // only after the write settled.
    expect(r.settled.indexOf("w1")).toBeGreaterThan(r.settled.indexOf("r2"));
    expect(r.settled.indexOf("r3")).toBeGreaterThan(r.settled.indexOf("w1"));
  });

  it("keeps results index-aligned with the input for a mixed sequence", async () => {
    const calls: Call[] = [
      { id: "w0", parallel: false },
      { id: "r1", parallel: true },
      { id: "r2", parallel: true },
      { id: "w3", parallel: false },
    ];
    const r = makeRunner();
    const out = await runToolsWithBarrier(calls, (c) => c.parallel, r.run);
    expect(out.map((o) => o.content)).toEqual(["w0", "r1", "r2", "w3"]);
  });

  it("does not start later calls after abort", async () => {
    const started: string[] = [];
    let abort = false;
    const out = await runToolsWithBarrier(
      ["w1", "w2"],
      () => false,
      async (id) => {
        started.push(id);
        abort = true;
        return { content: id };
      },
      { shouldAbort: () => abort },
    );
    expect(started).toEqual(["w1"]);
    expect(out[1]?.error?.code).toBe("cancelled");
  });

  it("caps parallel-safe batch concurrency to maxConcurrency and preserves order", async () => {
    const calls: Call[] = Array.from({ length: 12 }, (_, i) => ({
      id: `r${i}`,
      parallel: true,
    }));
    const r = makeRunner();
    const out = await runToolsWithBarrier(calls, (c) => c.parallel, r.run, {
      maxConcurrency: 3,
    });
    expect(r.maxInFlight).toBe(3);
    expect(out.map((o) => o.content)).toEqual(calls.map((c) => c.id));
  });
});

describe("first-failure semantics", () => {
  it("a throwing parallel tool is isolated: siblings complete and the batch resolves", async () => {
    const order: string[] = [];
    const results = await runToolsWithBarrier(
      ["r1", "boom", "r3"],
      () => true,
      async (name) => {
        await new Promise((r) => setTimeout(r, name === "boom" ? 1 : 5));
        if (name === "boom") throw new Error("tool bug: zod exploded");
        order.push(name);
        return { content: name, isError: false };
      },
    );
    // The batch RESOLVES (no rejection) with every index populated.
    expect(results).toHaveLength(3);
    expect(results[0].content).toBe("r1");
    expect(results[2].content).toBe("r3");
    expect(results[1].isError).toBe(true);
    expect(results[1].content).toContain("tool execution crashed");
    expect(results[1].content).toContain("zod exploded");
    // Siblings ran to completion — the throw did not abandon them.
    expect(order).toContain("r1");
    expect(order).toContain("r3");
  });

  it("a throwing exclusive tool is isolated to its own error result", async () => {
    const results = await runToolsWithBarrier(
      ["w1", "w2"],
      () => false,
      async (name) => {
        if (name === "w1") throw new Error("write tool bug");
        return { content: name, isError: false };
      },
    );
    expect(results[0].isError).toBe(true);
    expect(results[0].content).toContain("tool execution crashed");
    expect(results[1].content).toBe("w2");
  });

  it("an abort throw is NOT isolated — cancellation propagates and rejects the batch", async () => {
    const abort = new Error("this operation was aborted");
    abort.name = "AbortError";
    await expect(
      runToolsWithBarrier(
        ["r1"],
        () => true,
        async () => {
          throw abort;
        },
      ),
    ).rejects.toThrow(/aborted/i);
  });

  it("failure-as-value: an isError result never disturbs siblings (no abort semantics)", async () => {
    let siblingRan = false;
    const results = await runToolsWithBarrier(
      ["fail", "peer"],
      () => true,
      async (name) => {
        if (name === "fail") return { content: "command not found", isError: true };
        await new Promise((r) => setTimeout(r, 5));
        siblingRan = true;
        return { content: "peer-ok", isError: false };
      },
    );
    expect(results[0].isError).toBe(true);
    expect(siblingRan).toBe(true);
    expect(results[1].content).toBe("peer-ok");
  });
});
