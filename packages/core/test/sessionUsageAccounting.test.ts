import { describe, expect, it } from "vitest";

import type { Event } from "../src/types.js";
import { foldSubagentTreeSpendUSD, recordAdoptedUsage, summarizeSessionUsage } from "@codepilot/context/usageAccounting.js";
import { sumUsageFromEvents } from "@codepilot/subagent/usage.js";

function usageEvent(
  usage: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    costUSD?: number;
  },
  extra: Partial<Extract<Event, { type: "usage" }>> = {},
): Event {
  return { type: "usage", usage, ...extra } as Event;
}

describe("session usage accounting", () => {
  it("separates direct usage from attributed sub-agent rollups", () => {
    const events: Event[] = [
      usageEvent({ input: 100, output: 10, costUSD: 0.01 }, { model: "parent-model" }),
      usageEvent(
        { input: 200, output: 20, cacheRead: 30, costUSD: 0.02 },
        {
          rollup: true,
          model: "child-model",
          attribution: {
            kind: "subagent",
            parentToolCallId: "call_1",
            subagentSessionId: "sub_1",
            agentType: "worker",
            model: "child-model",
          },
        },
      ),
      usageEvent(
        { input: 300, output: 30, costUSD: 0.03 },
        {
          rollup: true,
          attribution: {
            kind: "subagent",
            parentToolCallId: "call_2",
            subagentSessionId: "sub_2",
            agentType: "worker",
            model: "child-model",
            teamRole: "specialist",
            teamMember: "sec",
          },
        },
      ),
    ];

    const summary = summarizeSessionUsage(events, "parent-model");
    expect(summary.input).toBe(600);
    expect(summary.output).toBe(60);
    expect(summary.costUSD).toBeCloseTo(0.06);
    expect(summary.direct).toMatchObject({
      input: 100,
      output: 10,
      costUSD: 0.01,
    });
    expect(summary.subagents).toMatchObject({
      input: 500,
      output: 50,
      costUSD: 0.05,
    });
    expect(summary.subagentRows).toHaveLength(2);
    expect(summary.subagentRows[1]).toMatchObject({
      parentToolCallId: "call_2",
      subagentSessionId: "sub_2",
      teamRole: "specialist",
      teamMember: "sec",
      events: 1,
    });
    expect(summary.subagentRows[1]!.usage.costUSD).toBeCloseTo(0.03);
  });

  it("estimates row cost with the row's own model and marks unpriced rows", () => {
    const events: Event[] = [
      usageEvent({ input: 1_000_000, output: 0 }, { model: "gemini-2.5-flash-lite" }),
      usageEvent({ input: 100, output: 0 }, { model: "not-a-priced-model" }),
    ];
    const summary = summarizeSessionUsage(events, "not-a-priced-model");
    expect(summary.costUSD).toBeCloseTo(0.1);
    expect(summary.unpricedEvents).toBe(1);
  });
});

describe("nested team-tree rollup transitivity", () => {
  it("a grandchild's cost reaches the root through the inclusive rollup chain without double counting", () => {
    // C's terminal rollup lands in B's transcript as an attributed usage row
    const cRollupInB = usageEvent(
      { input: 30, output: 20, costUSD: 0.003 },
      {
        rollup: true,
        attribution: {
          kind: "subagent",
          parentToolCallId: "call_c",
          subagentSessionId: "sub_c",
        },
      },
    );
    const bEvents: Event[] = [usageEvent({ input: 100, output: 50, costUSD: 0.01 }), cRollupInB];
    // B's runner-facing usage sums every usage row in its own transcript,
    // direct and delegated alike — the inclusive subtree total
    const bInclusive = sumUsageFromEvents(bEvents, "m");
    expect(bInclusive.input).toBe(130);
    expect(bInclusive.output).toBe(70);
    expect(bInclusive.costUSD).toBeCloseTo(0.013);

    // that inclusive total is what B's completion rolls up into A's transcript
    const aEvents: Event[] = [
      usageEvent({ input: 200, output: 100, costUSD: 0.02 }),
      usageEvent(
        {
          input: bInclusive.input,
          output: bInclusive.output,
          costUSD: bInclusive.costUSD,
        },
        {
          rollup: true,
          attribution: {
            kind: "subagent",
            parentToolCallId: "call_b",
            subagentSessionId: "sub_b",
          },
        },
      ),
    ];
    const summary = summarizeSessionUsage(aEvents, "m");
    expect(summary.input).toBe(330);
    expect(summary.output).toBe(170);
    expect(summary.costUSD).toBeCloseTo(0.033);
    expect(summary.direct).toMatchObject({ input: 200, output: 100 });
    expect(summary.subagents).toMatchObject({ input: 130, output: 70 });
    // C is folded into B's row, not double-counted as a separate row: the root
    // ledger shows one row per direct child, inclusive of that child's subtree
    expect(summary.subagentRows).toHaveLength(1);
    expect(summary.subagentRows[0]).toMatchObject({
      subagentSessionId: "sub_b",
      events: 1,
    });
    expect(summary.subagentRows[0]!.usage.input).toBe(130);
  });

  it("usage rows nested inside progress wrappers are not double-billed by either fold", () => {
    const wrapped = {
      type: "subagent_progress",
      event: {
        type: "usage",
        usage: { input: 999, output: 999, costUSD: 9.99 },
      },
    } as unknown as Event;
    const events: Event[] = [usageEvent({ input: 10, output: 5, costUSD: 0.001 }), wrapped];
    expect(sumUsageFromEvents(events, "m").input).toBe(10);
    expect(summarizeSessionUsage(events, "m").input).toBe(10);
  });

  it("prices rollup rows by the attribution model even when the row model differs", () => {
    const events: Event[] = [
      usageEvent(
        { input: 1_000_000, output: 0 },
        {
          rollup: true,
          model: "not-a-priced-model",
          attribution: {
            kind: "subagent",
            parentToolCallId: "call_1",
            agentType: "worker",
            model: "gemini-2.5-flash-lite",
          },
        },
      ),
    ];
    const summary = summarizeSessionUsage(events, "also-unpriced");
    expect(summary.costUSD).toBeGreaterThan(0);
    expect(summary.unpricedEvents).toBe(0);
  });

  it("falls back to the session model when a row carries neither attribution nor model", () => {
    const events: Event[] = [usageEvent({ input: 1_000_000, output: 0 })];
    const summary = summarizeSessionUsage(events, "gemini-2.5-flash-lite");
    expect(summary.costUSD).toBeGreaterThan(0);
    expect(summary.unpricedEvents).toBe(0);
  });

  it("prefers the row model over the session fallback for direct rows", () => {
    const events: Event[] = [usageEvent({ input: 1_000_000, output: 0 }, { model: "gemini-2.5-flash-lite" })];
    const priced = summarizeSessionUsage(events, "not-a-priced-model");
    expect(priced.costUSD).toBeGreaterThan(0);
    expect(priced.unpricedEvents).toBe(0);
  });
});

describe("foldSubagentTreeSpendUSD", () => {
  it("sums attributed rollups and ignores direct usage", () => {
    const events: Event[] = [
      usageEvent({ input: 1000, output: 500, costUSD: 0.5 }),
      usageEvent(
        { input: 100, output: 50, costUSD: 0.1 },
        {
          rollup: true,
          attribution: {
            kind: "subagent",
            parentToolCallId: "a",
            subagentSessionId: "s1",
          },
        },
      ),
      usageEvent(
        { input: 200, output: 100, costUSD: 0.2 },
        {
          rollup: true,
          attribution: {
            kind: "subagent",
            parentToolCallId: "b",
            subagentSessionId: "s2",
          },
        },
      ),
    ];
    expect(foldSubagentTreeSpendUSD(events, "m")).toBeCloseTo(0.3);
  });

  it("progress-wrapped usage rows are not counted", () => {
    const wrapped = {
      type: "subagent_progress",
      event: {
        type: "usage",
        usage: { input: 999, output: 999, costUSD: 9.99 },
      },
    } as unknown as Event;
    const events: Event[] = [
      usageEvent(
        { input: 100, output: 50, costUSD: 0.1 },
        {
          rollup: true,
          attribution: {
            kind: "subagent",
            parentToolCallId: "a",
            subagentSessionId: "s1",
          },
        },
      ),
      wrapped,
    ];
    expect(foldSubagentTreeSpendUSD(events, "m")).toBeCloseTo(0.1);
  });

  it("estimates unpriced rows by the attribution model and counts nothing when unpriceable", () => {
    const events: Event[] = [
      usageEvent(
        { input: 1_000_000, output: 0 },
        {
          rollup: true,
          attribution: {
            kind: "subagent",
            parentToolCallId: "a",
            subagentSessionId: "s1",
            model: "gemini-2.5-flash-lite",
          },
        },
      ),
      usageEvent(
        { input: 1_000_000, output: 0 },
        {
          rollup: true,
          attribution: {
            kind: "subagent",
            parentToolCallId: "b",
            subagentSessionId: "s2",
            model: "not-a-priced-model",
          },
        },
      ),
    ];
    const folded = foldSubagentTreeSpendUSD(events, "also-unpriced");
    expect(folded).toBeGreaterThan(0);
    const pricedOnly = foldSubagentTreeSpendUSD([events[0]!], "also-unpriced");
    expect(folded).toBeCloseTo(pricedOnly);
  });

  it("an empty or attribution-free history seeds zero", () => {
    expect(foldSubagentTreeSpendUSD([], "m")).toBe(0);
    expect(foldSubagentTreeSpendUSD([usageEvent({ input: 1000, output: 500, costUSD: 0.5 })], "m")).toBe(0);
  });
});

describe("recordAdoptedUsage", () => {
  function harness() {
    const persisted: Array<Record<string, unknown>> = [];
    const tracked: number[] = [];
    const host = {
      persistEvent: (e: unknown) => persisted.push(e as Record<string, unknown>),
      treeCostLedger: { track: (usd: number) => tracked.push(usd) },
    };
    return { host, persisted, tracked };
  }

  it("persists a rollup usage row carrying subagent attribution and the frozen model", () => {
    const { host, persisted } = harness();
    recordAdoptedUsage(host as never, {
      sessionId: "sub_1",
      usage: {
        input: 100,
        output: 40,
        cacheRead: 0,
        cacheWrite: 0,
        costUSD: 0.25,
      },
      model: "gpt-5",
    });
    expect(persisted).toHaveLength(1);
    const row = persisted[0]!;
    expect(row.type).toBe("usage");
    expect(row.rollup).toBe(true);
    expect(row.model).toBe("gpt-5");
    expect((row.attribution as { subagentSessionId: string }).subagentSessionId).toBe("sub_1");
  });

  it("feeds the live pool the row cost so enforcement applies in the adopting session", () => {
    const { host, tracked } = harness();
    recordAdoptedUsage(host as never, {
      sessionId: "sub_1",
      usage: {
        input: 100,
        output: 40,
        cacheRead: 0,
        cacheWrite: 0,
        costUSD: 0.25,
      },
    });
    expect(tracked).toEqual([0.25]);
  });

  it("zero-cost rows persist but do not touch the pool", () => {
    const { host, persisted, tracked } = harness();
    recordAdoptedUsage(host as never, {
      sessionId: "sub_1",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    expect(persisted).toHaveLength(1);
    expect(tracked).toHaveLength(0);
  });

  it("a missing ledger skips the feed without failing the persist", () => {
    const persisted: unknown[] = [];
    recordAdoptedUsage({ persistEvent: (e: unknown) => persisted.push(e) } as never, {
      sessionId: "sub_1",
      usage: {
        input: 5,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        costUSD: 0.1,
      },
    });
    expect(persisted).toHaveLength(1);
  });
});
