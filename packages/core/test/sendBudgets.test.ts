// computeSendBudgets acceptance: the calibration arithmetic — estimator-lag
// scaling, the 4k floor, the near-window trim ceiling — is a pure numerical
// matrix, provable without a provider.

import { describe, expect, it } from "vitest";
import { computeSendBudgets, type SendBudgetArgs } from "@codepilot/agentloop/agent-run/compactionGate.js";

function base(overrides: Partial<SendBudgetArgs> = {}): SendBudgetArgs {
  return {
    estLive: 50_000,
    lastInputTokens: 0,
    hardBudget: 100_000,
    contextWindow: 200_000,
    calibrationRatio: 1.25,
    hardTrimRatio: 0.8,
    providerInputRatio: 0.92,
    ...overrides,
  };
}

describe("computeSendBudgets calibration", () => {
  it("before the first real usage, keeps heuristic headroom via hardTrimRatio", () => {
    const b = computeSendBudgets(base());
    expect(b.sendHardBudget).toBe(80_000);
    expect(b.nearWindow).toBe(true);
  });

  it("the 4k floor binds even when the ratio-scaled budget would go lower", () => {
    const b = computeSendBudgets(base({ hardBudget: 4_500 }));
    expect(b.sendHardBudget).toBe(4_000);
  });

  it("within the calibration ratio, the hard budget passes through unscaled", () => {
    // ratio = 60/50 = 1.2 < 1.25 — estimator is close enough.
    const b = computeSendBudgets(base({ lastInputTokens: 60_000 }));
    expect(b.sendHardBudget).toBe(100_000);
  });

  it("beyond the calibration ratio, the budget scales down by the measured lag", () => {
    // ratio = 100/50 = 2.0 > 1.25 — estimator severely undercounts.
    const b = computeSendBudgets(base({ lastInputTokens: 100_000 }));
    expect(b.sendHardBudget).toBe(50_000);
  });

  it("the scaled-down budget never goes below the 4k floor", () => {
    const b = computeSendBudgets(base({ lastInputTokens: 100_000, hardBudget: 5_000 }));
    expect(b.sendHardBudget).toBe(4_000);
  });
});

describe("computeSendBudgets near-window trim ceiling", () => {
  it("away from the window, the trim ceiling floats above the live estimate", () => {
    // lastInputTokens 60k < 92% of 200k (184k) — comfortably inside the window.
    const b = computeSendBudgets(base({ lastInputTokens: 60_000 }));
    expect(b.nearWindow).toBe(false);
    expect(b.trimBudget).toBe(Math.max(100_000, 50_000 + 1_024));
  });

  it("near the window, the trim ceiling collapses to the hard budget", () => {
    const b = computeSendBudgets(base({ lastInputTokens: 190_000, estLive: 100_000 }));
    expect(b.nearWindow).toBe(true);
    expect(b.trimBudget).toBe(b.sendHardBudget);
  });

  it("the floating ceiling follows estLive + 1024 when that exceeds the hard budget", () => {
    // ratio 130/120 within calibration → hard budget unscaled at 100k, but the
    // live estimate is larger: the ceiling floats to keep the send view stable.
    const b = computeSendBudgets(base({ lastInputTokens: 130_000, estLive: 120_000 }));
    expect(b.nearWindow).toBe(false);
    expect(b.trimBudget).toBe(120_000 + 1_024);
  });

  it("the trim ceiling never drops below the hard budget", () => {
    // Small live estimate: max() binds at the unscaled hard budget.
    const b = computeSendBudgets(base({ lastInputTokens: 60_000 }));
    expect(b.trimBudget).toBeGreaterThanOrEqual(b.sendHardBudget);
  });
});
