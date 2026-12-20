import { describe, expect, it } from "vitest";
import { decideAttemptSizeRecovery, executeSizeRecovery } from "@codepilot/agentloop/agent-run/sizeRecovery.js";

const base = {
  failureKind: "payload_too_large" as const,
  payloadAttempt: 0,
  overflowAttempt: 0,
  emergencyCompactionEnabled: true,
  compactNowAvailable: true,
  overflowCompacted: false,
};

describe("decideAttemptSizeRecovery", () => {
  it("walks the payload shrink ladder in order", () => {
    expect(decideAttemptSizeRecovery(base)).toEqual({ kind: "payload-shrink", step: 0.5 });
    expect(decideAttemptSizeRecovery({ ...base, payloadAttempt: 1 })).toEqual({ kind: "payload-shrink", step: 0.3 });
    expect(decideAttemptSizeRecovery({ ...base, payloadAttempt: 2 })).toEqual({ kind: "payload-shrink", step: 0.2 });
  });

  it("stops payload recovery when the ladder is spent", () => {
    expect(decideAttemptSizeRecovery({ ...base, payloadAttempt: 3 })).toEqual({ kind: "none" });
  });

  it("compacts once on the first overflow when compaction is available", () => {
    expect(
      decideAttemptSizeRecovery({ ...base, failureKind: "context_overflow" }),
    ).toEqual({ kind: "overflow-shrink", step: 0.6, compact: true });
  });

  it("does not compact again after the overflow compaction marker", () => {
    expect(
      decideAttemptSizeRecovery({
        ...base,
        failureKind: "context_overflow",
        overflowAttempt: 1,
        overflowCompacted: true,
      }),
    ).toEqual({ kind: "overflow-shrink", step: 0.4, compact: false });
  });

  it("still shrinks overflow when compactNow is unavailable", () => {
    expect(
      decideAttemptSizeRecovery({
        ...base,
        failureKind: "context_overflow",
        compactNowAvailable: false,
      }),
    ).toEqual({ kind: "overflow-shrink", step: 0.6, compact: false });
  });

  it("uses one emergency compaction for overflow even when automatic compaction is off", () => {
    expect(
      decideAttemptSizeRecovery({
        ...base,
        failureKind: "context_overflow",
      }),
    ).toEqual({ kind: "overflow-shrink", step: 0.6, compact: true });
  });

  it("still shrinks overflow without compacting when emergency compaction is explicitly disabled", () => {
    expect(
      decideAttemptSizeRecovery({
        ...base,
        failureKind: "context_overflow",
        emergencyCompactionEnabled: false,
      }),
    ).toEqual({ kind: "overflow-shrink", step: 0.6, compact: false });
  });

  it("uses one zero-cost token-budget reset when the overflow ladder is spent", () => {
    expect(
      decideAttemptSizeRecovery({
        ...base,
        failureKind: "context_overflow",
        overflowAttempt: 3,
        overflowCompacted: true,
        tokenBudgetResetAvailable: true,
        tokenBudgetResetUsed: false,
      }),
    ).toEqual({ kind: "token-budget-reset" });
  });

  it("stops overflow recovery after the token-budget reset is spent", () => {
    expect(
      decideAttemptSizeRecovery({
        ...base,
        failureKind: "context_overflow",
        overflowAttempt: 3,
        overflowCompacted: true,
        tokenBudgetResetAvailable: true,
        tokenBudgetResetUsed: true,
      }),
    ).toEqual({ kind: "none" });
  });

  it("does not size-recover transient or fatal failures", () => {
    expect(decideAttemptSizeRecovery({ ...base, failureKind: "transient" })).toEqual({ kind: "none" });
    expect(decideAttemptSizeRecovery({ ...base, failureKind: "fatal" })).toEqual({ kind: "none" });
  });
});


describe("executeSizeRecovery token-budget reset", () => {
  it("installs the boundary, replaces history, and retries at the ordinary budget", async () => {
    const resetEvent = {
      type: "token_budget_reset",
      trigger: "overflow",
      reason: "overflow shrink ladder exhausted",
      message: "fresh window",
      tokensBefore: 100,
      tokensAfter: 10,
      level: "hard-trim",
      rungs: [],
    } as const;
    const replaced: unknown[][] = [];
    const retries: string[] = [];
    let resetCalls = 0;
    const messages = [{ role: "user" as const, content: [{ type: "text" as const, text: "wire" }] }];
    const state = {
      reasoningStripped: false,
      payloadAttempt: 0,
      overflowAttempt: 3,
      overflowCompacted: true,
      tokenBudgetReset: false,
    };

    const regenerated = await executeSizeRecovery({
      failureKind: "context_overflow",
      sawError: "context too long",
      state,
      prepareRegeneration: (async () => messages) as never,
      sendHardBudget: 12_000,
      emitAux: async (e) => {
        if (e.type === "retry") retries.push(e.reason);
      },
      emitAttempt: async () => undefined,
      attempt: 3,
      turnRetries: 6,
      emergencyCompactionEnabled: true,
      compactNow: undefined,
      resetTokenBudget: async () => {
        resetCalls += 1;
        return [resetEvent as never];
      },
      transcript: {
        replaceHistory: (next: unknown[]) => replaced.push(next),
      } as never,
    });

    expect(regenerated).toBe(messages);
    expect(resetCalls).toBe(1);
    expect(replaced).toEqual([[resetEvent]]);
    expect(state.tokenBudgetReset).toBe(true);
    expect(retries[0]).toContain("zero-cost token-budget boundary");
  });
});
