// Branch-matrix tests for pure projection modules: session usage accounting
// and background sub-agent job reconciliation. Both are IO-free folds over
// event rows — coverage gaps were untested conditional arms, not missing
// integration harnesses.

import { describe, it, expect } from "vitest";
import { summarizeSessionUsage } from "@codepilot/context/usageAccounting.js";
import { projectBackgroundSubagentJobs, mergeLiveBackgroundSubagentJobs, staleRunningBackgroundSubagentJobs } from "../src/backgroundJobs.js";
import type { Event } from "@codepilot/contracts/events.js";

function usageRow(over: Record<string, unknown>): Event {
  return {
    type: "usage",
    model: "mock-large",
    usage: { input: 10, output: 5 },
    ...over,
  } as unknown as Event;
}

describe("summarizeSessionUsage branch matrix", () => {
  it("direct rows without attribution accumulate into direct, not subagents", () => {
    const s = summarizeSessionUsage([usageRow({})], "mock-large");
    expect(s.input).toBe(10);
    expect(s.direct.input).toBe(10);
    expect(s.subagents.input).toBe(0);
    expect(s.subagentRows).toEqual([]);
  });

  it("subagent attribution rows group by identity key; same key merges", () => {
    const attribution = {
      kind: "subagent",
      parentToolCallId: "tc1",
      subagentSessionId: "sub1",
      agentType: "worker",
      teamRole: "implementer",
      teamMember: "alice",
    };
    const rows = [
      usageRow({ attribution, usage: { input: 10, output: 5, costUSD: 0.01 } }),
      usageRow({ attribution, usage: { input: 20, output: 8, costUSD: 0.02 } }),
      usageRow({
        attribution: { kind: "subagent", parentToolCallId: "tc2" },
        usage: { input: 1, output: 1 },
      }),
    ];
    const s = summarizeSessionUsage(rows, "mock-large");
    expect(s.subagentRows.length).toBe(2);
    const merged = s.subagentRows.find((r) => r.parentToolCallId === "tc1");
    expect(merged?.usage.input).toBe(30);
    expect(merged?.events).toBe(2);
    expect(merged?.teamMember).toBe("alice");
    expect(s.direct.input).toBe(0);
    expect(s.subagents.input).toBe(31);
  });

  it("unpriced rows count toward unpricedEvents; costUSD rows sum exactly", () => {
    const s = summarizeSessionUsage(
      [
        usageRow({
          model: "totally-unknown-model-xyz",
          usage: { input: 1, output: 1 },
        }),
        usageRow({ usage: { input: 1, output: 1, costUSD: 0.5 } }),
      ],
      "totally-unknown-model-xyz",
    );
    expect(s.unpricedEvents).toBe(1);
    expect(s.costUSD).toBe(0.5);
  });

  it("zero usage events yield zeroed totals without NaN cost", () => {
    const s = summarizeSessionUsage([], undefined);
    expect(s.input).toBe(0);
    expect(s.unpricedEvents).toBe(0);
    expect(s.subagentRows).toEqual([]);
  });

  it("missing usage dimensions default to zero", () => {
    const s = summarizeSessionUsage([usageRow({ usage: { input: 3 } })], "m");
    expect(s.output).toBe(0);
    expect(s.cacheRead).toBe(0);
    expect(s.cacheWrite).toBe(0);
  });
});

function subagentRow(over: Record<string, unknown>): Event {
  return {
    type: "subagent",
    background: true,
    sessionId: "s1",
    parentToolCallId: "tc1",
    index: 0,
    objective: "obj",
    ...over,
  } as unknown as Event;
}

describe("backgroundJobs projection branch matrix", () => {
  it("lifecycle rows fold into one job per session; terminal state sets finishedAt", () => {
    const jobs = projectBackgroundSubagentJobs([subagentRow({ ts: 100, state: "running" }), subagentRow({ ts: 200, state: "ok", summary: "done", steps: 4 })]);
    expect(jobs.length).toBe(1);
    expect(jobs[0].status).toBe("ok");
    expect(jobs[0].startedAt).toBe(100);
    expect(jobs[0].updatedAt).toBe(200);
    expect(jobs[0].finishedAt).toBe(200);
    expect(jobs[0].summary).toBe("done");
    expect(jobs[0].steps).toBe(4);
  });

  it("completion notices update only jobs already projected from lifecycle rows", () => {
    const notice = {
      type: "system_notice",
      kind: "background_subagent_completion",
      subagentSessionId: "s1",
      subagentStatus: "failed",
      ts: 300,
    } as unknown as Event;
    const orphan = projectBackgroundSubagentJobs([notice]);
    expect(orphan).toEqual([]);
    const jobs = projectBackgroundSubagentJobs([subagentRow({ ts: 100 }), notice]);
    expect(jobs[0].status).toBe("failed");
    expect(jobs[0].finishedAt).toBe(300);
  });

  it("non-background and foreign rows are ignored; jobs sort by startedAt", () => {
    const jobs = projectBackgroundSubagentJobs([
      subagentRow({ sessionId: "sB", ts: 50 }),
      subagentRow({ sessionId: "sA", ts: 10 }),
      {
        type: "subagent",
        background: false,
        sessionId: "fg",
        ts: 1,
      } as unknown as Event,
      {
        type: "message",
        id: "m",
        role: "user",
        content: [],
        ts: 1,
      } as unknown as Event,
    ]);
    expect(jobs.map((j) => j.sessionId)).toEqual(["sA", "sB"]);
  });

  it("live merge overlays registry state and fills defaults for fresh entries", () => {
    const projected = projectBackgroundSubagentJobs([subagentRow({ ts: 100 })]);
    const merged = mergeLiveBackgroundSubagentJobs(projected, [
      {
        sessionId: "s1",
        objective: "",
        status: "running",
        startedAt: 100,
      } as never,
      {
        sessionId: "s2",
        objective: "fresh",
        status: "running",
        startedAt: 150,
        runSeq: 2,
        summary: "s",
        steps: 1,
      } as never,
    ]);
    expect(merged.length).toBe(2);
    const s2 = merged.find((j) => j.sessionId === "s2");
    expect(s2?.live).toBe(true);
    expect(s2?.objective).toBe("fresh");
    expect(s2?.parentToolCallId).toBe("");
    const s1 = merged.find((j) => j.sessionId === "s1");
    expect(s1?.objective).toBe("obj");
  });

  it("stale detection keeps only running jobs absent from the live registry", () => {
    const events = [subagentRow({ sessionId: "s1", ts: 100, state: "running" }), subagentRow({ sessionId: "s2", ts: 100, state: "ok" })];
    const stale = staleRunningBackgroundSubagentJobs(events, []);
    expect(stale.map((j) => j.sessionId)).toEqual(["s1"]);
    const none = staleRunningBackgroundSubagentJobs(events, [{ sessionId: "s1", status: "running" } as never]);
    expect(none).toEqual([]);
  });
});
