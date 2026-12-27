import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setTuiEngineRpc, type TuiEngineRpc } from "../src/engineRpc.js";

import { faceify } from "./sessionFake.js";

import { handleShowCost, handleShowHooks, handleShowInvocations, handleShowTasks, handleShowUsage } from "../src/ui/app/handlersIntrospection.js";

function makeHost(overrides: Record<string, unknown> = {}) {
  const notices: string[] = [];
  const viewerCalls: unknown[] = [];
  const host = {
    session: faceify({
      getHookEngine: () => {
        throw new Error("engine gone");
      },
      getToolInvocationLedger: async () => [{ tool: "bash", id: "1" }],
      listBackgroundSubagents: async () => [{ id: "job_1" }],
      getCwd: () => "/tmp",
      ...overrides,
    }),
    dispatch: (a: { type: string; text?: string }) => {
      if (a.text) notices.push(a.text);
    },
    setInvocationViewer: (v: unknown) => viewerCalls.push(v),
    setTaskViewer: (v: unknown) => viewerCalls.push(v),
  } as never;
  return { host, notices, viewerCalls };
}

describe("introspection handlers", () => {
  beforeEach(() => {
    setTuiEngineRpc({
      describeHooks: async () => {
        throw new Error("engine gone");
      },
    } as unknown as TuiEngineRpc);
  });
  afterEach(() => setTuiEngineRpc(undefined));

  it("invocations passes ledger entries and args to the viewer", async () => {
    const { host, viewerCalls } = makeHost();
    const out = await handleShowInvocations({ kind: "show-invocations", args: "bash" } as never, host);
    expect(out).toEqual({ kind: "done" });
    expect(viewerCalls[0]).toEqual({
      entries: [{ tool: "bash", id: "1" }],
      args: "bash",
    });
  });

  it("invocations omits args when absent", async () => {
    const { host, viewerCalls } = makeHost();
    await handleShowInvocations({ kind: "show-invocations" } as never, host);
    expect(viewerCalls[0]).toEqual({ entries: [{ tool: "bash", id: "1" }] });
  });

  it("invocations surfaces ledger failure as a notice", async () => {
    const { host, notices } = makeHost({
      getToolInvocationLedger: async () => {
        throw new Error("ledger corrupt");
      },
    });
    await handleShowInvocations({ kind: "show-invocations" } as never, host);
    expect(notices[0]).toContain("Failed to query invocations: ledger corrupt");
  });

  it("tasks passes background jobs to the viewer", async () => {
    const { host, viewerCalls } = makeHost();
    await handleShowTasks({ kind: "show-tasks" } as never, host);
    expect(viewerCalls[0]).toEqual({ jobs: [{ id: "job_1" }] });
  });

  it("tasks surfaces listing failure as a notice", async () => {
    const { host, notices } = makeHost({
      listBackgroundSubagents: async () => {
        throw new Error("registry lost");
      },
    });
    await handleShowTasks({ kind: "show-tasks" } as never, host);
    expect(notices[0]).toContain("Failed to query background tasks: registry lost");
  });

  it("hooks surfaces engine failure as a notice", async () => {
    const { host, notices } = makeHost();
    await handleShowHooks({ kind: "show-hooks" } as never, host);
    expect(notices[0]).toContain("Failed to query hooks: engine gone");
  });
});

function usageFixture(overrides: Record<string, unknown> = {}) {
  return {
    input: 1000,
    output: 200,
    cacheRead: 400,
    cacheWrite: 100,
    costUSD: 0.5,
    unpricedEvents: 0,
    direct: {
      input: 600,
      output: 100,
      cacheRead: 300,
      cacheWrite: 60,
      costUSD: 0.3,
    },
    subagents: {
      input: 400,
      output: 100,
      cacheRead: 100,
      cacheWrite: 40,
      costUSD: 0.2,
    },
    subagentRows: [],
    ...overrides,
  };
}

function usageHost(usage: Record<string, unknown>, waste: Record<string, unknown> = {}) {
  const notices: string[] = [];
  const host = {
    session: faceify({
      getUsage: () => usage,
      getCacheWaste: async () => ({
        wastedTokens: 0,
        wastedCostUSD: 0,
        misses: [],
        expectedRebills: 0,
        ...waste,
      }),
    }),
    dispatch: (a: { type: string; text?: string }) => {
      if (a.text) notices.push(a.text);
    },
  } as never;
  return { host, notices };
}

describe("handleShowCost", () => {
  it("unpriced model renders the unknown-cost line", async () => {
    const { host, notices } = usageHost(usageFixture({ costUSD: undefined }));
    await handleShowCost({ kind: "show-cost" } as never, host);
    expect(notices[0]).toContain("unknown (model not in the cost catalog)");
  });

  it("unpriced events append the + unpriced suffix", async () => {
    const { host, notices } = usageHost(usageFixture({ unpricedEvents: 2 }));
    await handleShowCost({ kind: "show-cost" } as never, host);
    expect(notices[0]).toContain("$0.5000 + unpriced");
  });

  it("tree budget exhausted state renders remaining clamped at zero", async () => {
    const { host, notices } = usageHost(
      usageFixture({
        treeBudget: { usd: 3.5, budgetUsd: 3.0, exceeded: true },
      }),
    );
    await handleShowCost({ kind: "show-cost" } as never, host);
    expect(notices[0]).toContain("exhausted $0.0000");
  });

  it("tree budget under spend renders remaining headroom", async () => {
    const { host, notices } = usageHost(
      usageFixture({
        treeBudget: { usd: 1.0, budgetUsd: 3.0, exceeded: false },
      }),
    );
    await handleShowCost({ kind: "show-cost" } as never, host);
    expect(notices[0]).toContain("remaining $2.0000");
  });

  it("sub-agent rows cap at eight with an overflow count line", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      subagentSessionId: `sub_${i}`,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        costUSD: 0.01,
      },
    }));
    const { host, notices } = usageHost(usageFixture({ subagentRows: rows }));
    await handleShowCost({ kind: "show-cost" } as never, host);
    expect(notices[0]).toContain("… 2 more sub-agent row(s)");
    expect(notices[0]).toContain("sub_7");
    expect(notices[0]).not.toContain("sub_8:");
  });

  it("no sub-agent spend omits the direct/sub-agent split entirely", async () => {
    const { host, notices } = usageHost(
      usageFixture({
        subagents: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    );
    await handleShowCost({ kind: "show-cost" } as never, host);
    expect(notices[0]).not.toContain("direct:");
    expect(notices[0]).not.toContain("sub-agents:");
  });
});

describe("handleShowUsage", () => {
  it("hit rate divides cache read by total billed input", async () => {
    // billed = input + cacheRead + cacheWrite = 1000+400+100=1500; hit = 400/1500
    const { host, notices } = usageHost(usageFixture());
    await handleShowUsage({ kind: "show-usage" } as never, host);
    expect(notices[0]).toContain("cache hit 26.7%");
  });

  it("cold-start misses are excluded from per-cause attribution", async () => {
    const { host, notices } = usageHost(usageFixture(), {
      wastedTokens: 500,
      misses: [{ cause: "cold_start", missedTokens: 500, turnIndex: 0 }],
    });
    await handleShowUsage({ kind: "show-usage" } as never, host);
    expect(notices[0]).not.toContain("cold_start");
  });

  it("cause lines sort by tokens descending", async () => {
    const { host, notices } = usageHost(usageFixture(), {
      wastedTokens: 900,
      misses: [
        { cause: "model_switch", missedTokens: 300, turnIndex: 1 },
        { cause: "idle_expiry", missedTokens: 600, turnIndex: 2 },
      ],
    });
    await handleShowUsage({ kind: "show-usage" } as never, host);
    const text = notices[0]!;
    expect(text.indexOf("idle expiry")).toBeLessThan(text.indexOf("model switch"));
  });

  it("worst prefix break surfaces the first changed sent-prefix byte", async () => {
    const { host, notices } = usageHost(usageFixture(), {
      wastedTokens: 800,
      misses: [
        {
          cause: "system",
          missedTokens: 200,
          turnIndex: 3,
          breakRegion: "system",
          breakOffset: 12,
        },
        {
          cause: "tools",
          missedTokens: 600,
          turnIndex: 5,
          breakRegion: "tools",
          breakOffset: 4,
        },
      ],
    });
    await handleShowUsage({ kind: "show-usage" } as never, host);
    expect(notices[0]).toContain("worst prefix break: turn 6");
    expect(notices[0]).toContain("tools first differed at byte 4");
  });

  it("expected re-bills line absent when zero", async () => {
    const { host, notices } = usageHost(usageFixture());
    await handleShowUsage({ kind: "show-usage" } as never, host);
    expect(notices[0]).not.toContain("expected re-bills");
  });
});
