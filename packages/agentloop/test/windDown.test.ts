// windDown acceptance: the turn-budget / stall-ladder / consecutive-failure
// decision matrix is provable without a provider — pure input->decision.
// Pins the SEMANTIC outcomes (lock flags, warning flags, notice counts,
// suppression order), not exact copy strings, so tier copy stays editable.

import { describe, expect, it } from "vitest";
import { decideWindDown, type WindDownInput } from "../src/agent-run/windDown.js";

function base(overrides: Partial<WindDownInput> = {}): WindDownInput {
  return {
    turn: 5,
    windDownAt: Number.POSITIVE_INFINITY,
    remainingNudgeAt: 3,
    isSubagent: false,
    subagentSynthesisBonus: false,
    turnsSinceNoProgress: 0,
    turnsSinceNoExploration: 0,
    consecutiveFailureTurns: 0,
    noProgress: { soft: 3, strong: 6, lock: 9 },
    noExploration: { soft: 4, strong: 8, lock: 0 },
    ...overrides,
  };
}

describe("decideWindDown turn-budget ladder", () => {
  it("unbounded budget with no stalls is fully quiet", () => {
    const d = decideWindDown(base());
    expect(d.lockToolsThisTurn).toBe(false);
    expect(d.wrapUpTrailingUser).toBeUndefined();
    expect(d.budgetWarning).toBe(false);
    expect(d.notices).toEqual([]);
  });

  it("final turn locks tools with wrap-up copy even under an unbounded-adjacent budget", () => {
    const d = decideWindDown(base({ windDownAt: 6, turn: 5 }));
    expect(d.lockToolsThisTurn).toBe(true);
    expect(d.budgetWarning).toBe(true);
    expect(d.wrapUpTrailingUser).toBeTruthy();
  });

  it("turn 0 never triggers the budget ladder even at the boundary", () => {
    const d = decideWindDown(base({ windDownAt: 1, turn: 0 }));
    expect(d.lockToolsThisTurn).toBe(false);
    expect(d.wrapUpTrailingUser).toBeUndefined();
  });

  it("warning tier emits a notice without locking tools", () => {
    // remaining = 8 - 5 = 3 <= remainingNudgeAt(3), but > 1 — no lock.
    const d = decideWindDown(base({ windDownAt: 8, turn: 5, remainingNudgeAt: 3 }));
    expect(d.lockToolsThisTurn).toBe(false);
    expect(d.budgetWarning).toBe(true);
    expect(d.notices.length).toBe(1);
    expect(d.notices[0]).toMatch(/turns left|budget/i);
  });

  it("subagent synthesis bonus forces the lock with structured-conclusion copy", () => {
    const d = decideWindDown(
      base({
        windDownAt: 10,
        isSubagent: true,
        subagentProfile: "explore",
        subagentSynthesisBonus: true,
      }),
    );
    expect(d.lockToolsThisTurn).toBe(true);
    // Qualitative conclusion guidance, no section template.
    expect(d.wrapUpTrailingUser).toMatch(/what you did, what you found/);
  });

  it("subagent lock copy carries no section template regardless of profile", () => {
    const d = decideWindDown(
      base({
        windDownAt: 6,
        isSubagent: true,
        subagentProfile: "plan",
      }),
    );
    expect(d.wrapUpTrailingUser).toMatch(/what you did/);
    expect(d.wrapUpTrailingUser).not.toMatch(/### (Plan|Findings)/);
  });
});

describe("decideWindDown progress stall ladder", () => {
  it("soft tier emits one notice, no lock", () => {
    const d = decideWindDown(base({ turnsSinceNoProgress: 3 }));
    expect(d.lockToolsThisTurn).toBe(false);
    expect(d.notices.length).toBe(1);
    expect(d.notices[0]).toMatch(/no durable progress/i);
  });

  it("strong tier emits one notice, no lock", () => {
    const d = decideWindDown(base({ turnsSinceNoProgress: 6 }));
    expect(d.lockToolsThisTurn).toBe(false);
    expect(d.notices.length).toBe(1);
    expect(d.notices[0]).toMatch(/no durable progress/i);
  });

  it("lock tier locks tools with wrap-up copy", () => {
    const d = decideWindDown(base({ turnsSinceNoProgress: 9 }));
    expect(d.lockToolsThisTurn).toBe(true);
    expect(d.wrapUpTrailingUser).toBeTruthy();
  });

  it("lock tier is opt-in: lock=0 disables it entirely", () => {
    const d = decideWindDown(
      base({
        turnsSinceNoProgress: 99,
        noProgress: { soft: 3, strong: 6, lock: 0 },
      }),
    );
    expect(d.lockToolsThisTurn).toBe(false);
    // strong tier still fires its notice.
    expect(d.notices.length).toBe(1);
  });
});

describe("decideWindDown exploration stall ladder", () => {
  it("soft exploration tier steers toward narrowing, no lock", () => {
    const d = decideWindDown(base({ turnsSinceNoExploration: 4 }));
    expect(d.notices.length).toBe(1);
    expect(d.notices[0]).toMatch(/exploring|reading/i);
  });

  it("exploration lock fires only when opted in", () => {
    const off = decideWindDown(base({ turnsSinceNoExploration: 99 }));
    expect(off.lockToolsThisTurn).toBe(false);
    const on = decideWindDown(
      base({
        turnsSinceNoExploration: 12,
        noExploration: { soft: 4, strong: 8, lock: 12 },
      }),
    );
    expect(on.lockToolsThisTurn).toBe(true);
  });

  it("write-ladder lock suppresses exploration tiers on the same turn", () => {
    const d = decideWindDown(
      base({
        turnsSinceNoProgress: 9,
        turnsSinceNoExploration: 8,
        noExploration: { soft: 4, strong: 8, lock: 0 },
      }),
    );
    expect(d.lockToolsThisTurn).toBe(true);
    // No piling a second directive onto the locking turn.
    expect(d.notices).toEqual([]);
  });
});

describe("decideWindDown consecutive-failure notice", () => {
  it("fires at the threshold streak of 3", () => {
    const below = decideWindDown(base({ consecutiveFailureTurns: 2 }));
    expect(below.notices).toEqual([]);
    const at = decideWindDown(base({ consecutiveFailureTurns: 3 }));
    expect(at.notices.length).toBe(1);
    expect(at.notices[0]).toMatch(/different approach|change approach/i);
  });

  it("never locks tools — a different operation may well succeed", () => {
    const d = decideWindDown(base({ consecutiveFailureTurns: 10 }));
    expect(d.lockToolsThisTurn).toBe(false);
  });

  it("is suppressed once tools are locked anyway", () => {
    const d = decideWindDown(
      base({
        turnsSinceNoProgress: 9,
        consecutiveFailureTurns: 5,
      }),
    );
    expect(d.lockToolsThisTurn).toBe(true);
    expect(d.notices).toEqual([]);
  });

  it("emits at most one notice when stall and failure signals coincide", () => {
    const d = decideWindDown(
      base({
        turnsSinceNoProgress: 3,
        consecutiveFailureTurns: 3,
      }),
    );
    expect(d.notices.length).toBe(1);
    expect(d.notices[0]).toMatch(/different approach|change approach/i);
  });
});
