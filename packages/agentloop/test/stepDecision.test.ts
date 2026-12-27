import { decideFailedAttempt, type FailedAttemptDecision, TERMINAL_STOP_REASONS } from "../src/agent-run/stepDecision.js";
import { describe, expect, it } from "vitest";

const base = {
  failureKind: "transient" as const,
  startedToolCount: 0,
  streamedToolCallCount: 0,
  partialText: "partial answer",
  attempt: 0,
  turnRetries: 3,
  interruptResumes: 0,
  consecutiveSeals: 0,
  shrinkCount: 0,
  payloadAttempt: 0,
  overflowAttempt: 0,
  reasoningStripped: true,
  emergencyCompactionEnabled: true,
  compactNowAvailable: true,
  overflowCompacted: false,
  random: () => 0.5,
};

describe("decideFailedAttempt", () => {
  it("defines the terminal stop set once", () => {
    expect(TERMINAL_STOP_REASONS).toEqual([
      "completed",
      "user_stop",
      "error",
      "content_policy",
      "certificate",
      "retry_exhausted",
      "turn_budget",
      "cost_budget",
      "token_budget",
    ]);
  });

  it("ends certificate failures with a fix hint and never retries", () => {
    expect(
      decideFailedAttempt({
        ...base,
        failureKind: "fatal",
        errorMessage: "fetch failed UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      }),
    ).toEqual({
      kind: "end",
      stopReason: "certificate",
      hint: expect.stringContaining("NODE_EXTRA_CA_CERTS"),
    });
  });

  it("refuses content_policy even when a hook asks to retry", () => {
    expect(
      decideFailedAttempt({
        ...base,
        failureKind: "content_policy",
        hook: { decision: "retry", delayMs: 10 },
      }),
    ).toEqual({ kind: "end", stopReason: "content_policy" });
  });

  it("continues partial text when no tool started", () => {
    expect(decideFailedAttempt(base)).toEqual({
      kind: "continue-interrupted",
      delayMs: 1_500,
    });
  });

  it("honours Retry-After as a floor on the regenerate path", () => {
    expect(
      decideFailedAttempt({
        ...base,
        attempt: 1,
        retryAfterMs: 5_000,
        partialText: "",
      }),
    ).toMatchObject({
      kind: "regenerate",
      delayMs: 5_000,
    });
  });

  it("does not truncate Retry-After above 60s", () => {
    expect(
      decideFailedAttempt({
        ...base,
        attempt: 1,
        retryAfterMs: 90_000,
        partialText: "",
      }),
    ).toEqual({ kind: "regenerate", delayMs: 90_000 });
  });

  it("seals when a tool already started and still honours Retry-After", () => {
    expect(
      decideFailedAttempt({
        ...base,
        startedToolCount: 1,
        streamedToolCallCount: 1,
        retryAfterMs: 4_000,
      }),
    ).toEqual({ kind: "seal", retryable: true, delayMs: 4_000 });
  });

  it("does not truncate Retry-After above 60s on the sealed path", () => {
    expect(
      decideFailedAttempt({
        ...base,
        startedToolCount: 1,
        streamedToolCallCount: 1,
        retryAfterMs: 90_000,
      }),
    ).toEqual({ kind: "seal", retryable: true, delayMs: 90_000 });
  });

  it("uses the larger of Retry-After and a retrying hook delay on the sealed path", () => {
    const retryAfterLonger = decideFailedAttempt({
      ...base,
      startedToolCount: 1,
      streamedToolCallCount: 1,
      retryAfterMs: 9_000,
      hook: { decision: "retry", delayMs: 2_000 },
    });
    expect(retryAfterLonger).toEqual({ kind: "seal", retryable: true, delayMs: 9_000 });

    const hookLonger = decideFailedAttempt({
      ...base,
      startedToolCount: 1,
      streamedToolCallCount: 1,
      retryAfterMs: 4_000,
      hook: { decision: "retry", delayMs: 12_000 },
    });
    expect(hookLonger).toEqual({ kind: "seal", retryable: true, delayMs: 12_000 });
  });

  it("uses the larger of Retry-After and a retrying hook delay on the non-sealed path", () => {
    const retryAfterLonger = decideFailedAttempt({
      ...base,
      retryAfterMs: 9_000,
      hook: { decision: "retry", delayMs: 2_000 },
    });
    expect(retryAfterLonger).toEqual({ kind: "continue-interrupted", delayMs: 9_000 });

    const hookLonger = decideFailedAttempt({
      ...base,
      retryAfterMs: 4_000,
      hook: { decision: "retry", delayMs: 12_000 },
    });
    expect(hookLonger).toEqual({ kind: "continue-interrupted", delayMs: 12_000 });
  });

  it("ends a sealed fatal failure", () => {
    expect(
      decideFailedAttempt({
        ...base,
        failureKind: "fatal",
        startedToolCount: 1,
      }),
    ).toEqual({ kind: "end", stopReason: "error" });
  });

  it("lets a hook upgrade a kernel end within the extra retry envelope", () => {
    expect(
      decideFailedAttempt({
        ...base,
        failureKind: "fatal",
        hook: { decision: "retry", delayMs: 20 },
      }),
    ).toEqual({ kind: "continue-interrupted", delayMs: 1_500 });
  });

  it("lets a hook tighten a kernel retry to end", () => {
    expect(
      decideFailedAttempt({
        ...base,
        hook: { decision: "end", delayMs: 0 },
      }),
    ).toEqual({ kind: "end", stopReason: "error" });
  });

  it("selects payload shrink before transient handling", () => {
    expect(
      decideFailedAttempt({
        ...base,
        failureKind: "payload_too_large",
      }),
    ).toEqual({
      kind: "size",
      recovery: { kind: "payload-shrink", step: 0.5 },
    });
  });

  it("strips stale reasoning before size or retry", () => {
    expect(
      decideFailedAttempt({
        ...base,
        failureKind: "invalid_reasoning",
        reasoningStripped: false,
      }),
    ).toEqual({ kind: "strip-reasoning" });
  });

  it("falls through after a failed size execution on the same attempt", () => {
    expect(
      decideFailedAttempt({
        ...base,
        failureKind: "payload_too_large",
        skipSizeRecovery: true,
      }),
    ).toEqual({ kind: "end", stopReason: "error" });
  });

  it("applies Retry-After as a floor on the sealed non-transient path", () => {
    expect(
      decideFailedAttempt({
        ...base,
        failureKind: "payload_too_large",
        startedToolCount: 1,
        streamedToolCallCount: 1,
        retryAfterMs: 7_000,
      }),
    ).toEqual({
      kind: "seal",
      retryable: true,
      delayMs: 7_000,
      shrinkStep: "payload",
    });
  });

  it("keeps Retry-After as a floor when a hook supplies a shorter delay", () => {
    expect(
      decideFailedAttempt({
        ...base,
        retryAfterMs: 9_000,
        hook: { decision: "retry", delayMs: 20 },
      }),
    ).toEqual({ kind: "continue-interrupted", delayMs: 9_000 });
  });

  it("exhausts the interrupt-resume budget onto regenerate", () => {
    expect(decideFailedAttempt({ ...base, interruptResumes: 3 })).toEqual({
      kind: "regenerate",
      delayMs: 1_500,
    });
  });

  it("ends a fatal failure that started no tools", () => {
    expect(decideFailedAttempt({ ...base, failureKind: "fatal" })).toEqual({
      kind: "end",
      stopReason: "error",
    });
  });

  it("ends when the retry budget is spent", () => {
    expect(decideFailedAttempt({ ...base, attempt: 3 })).toEqual({
      kind: "end",
      stopReason: "retry_exhausted",
    });
  });

  it("covers every failure kind, started-tool flag, and hook decision with full decisions", () => {
    type FailureKind = (typeof base)["failureKind"] | "fatal" | "content_policy" | "payload_too_large" | "context_overflow" | "invalid_reasoning";
    type HookName = "none" | "retry" | "end";
    const hooks: Record<HookName, { decision: "retry" | "end"; delayMs: number } | undefined> = {
      none: undefined,
      retry: { decision: "retry", delayMs: 25 },
      end: { decision: "end", delayMs: 0 },
    };
    const cases: Array<{
      failureKind: FailureKind;
      startedToolCount: 0 | 1;
      hook: HookName;
      expected: FailedAttemptDecision;
    }> = [
      // transient
      { failureKind: "transient", startedToolCount: 0, hook: "none", expected: { kind: "continue-interrupted", delayMs: 1_500 } },
      { failureKind: "transient", startedToolCount: 0, hook: "retry", expected: { kind: "continue-interrupted", delayMs: 1_500 } },
      { failureKind: "transient", startedToolCount: 0, hook: "end", expected: { kind: "end", stopReason: "error" } },
      { failureKind: "transient", startedToolCount: 1, hook: "none", expected: { kind: "seal", retryable: true, delayMs: 1_500 } },
      { failureKind: "transient", startedToolCount: 1, hook: "retry", expected: { kind: "seal", retryable: true, delayMs: 1_500 } },
      { failureKind: "transient", startedToolCount: 1, hook: "end", expected: { kind: "end", stopReason: "retry_exhausted" } },
      // fatal
      { failureKind: "fatal", startedToolCount: 0, hook: "none", expected: { kind: "end", stopReason: "error" } },
      { failureKind: "fatal", startedToolCount: 0, hook: "retry", expected: { kind: "continue-interrupted", delayMs: 1_500 } },
      { failureKind: "fatal", startedToolCount: 0, hook: "end", expected: { kind: "end", stopReason: "error" } },
      { failureKind: "fatal", startedToolCount: 1, hook: "none", expected: { kind: "end", stopReason: "error" } },
      { failureKind: "fatal", startedToolCount: 1, hook: "retry", expected: { kind: "end", stopReason: "error" } },
      { failureKind: "fatal", startedToolCount: 1, hook: "end", expected: { kind: "end", stopReason: "error" } },
      // content_policy
      { failureKind: "content_policy", startedToolCount: 0, hook: "none", expected: { kind: "end", stopReason: "content_policy" } },
      { failureKind: "content_policy", startedToolCount: 0, hook: "retry", expected: { kind: "end", stopReason: "content_policy" } },
      { failureKind: "content_policy", startedToolCount: 0, hook: "end", expected: { kind: "end", stopReason: "content_policy" } },
      { failureKind: "content_policy", startedToolCount: 1, hook: "none", expected: { kind: "end", stopReason: "content_policy" } },
      { failureKind: "content_policy", startedToolCount: 1, hook: "retry", expected: { kind: "end", stopReason: "content_policy" } },
      { failureKind: "content_policy", startedToolCount: 1, hook: "end", expected: { kind: "end", stopReason: "content_policy" } },
      // payload_too_large
      {
        failureKind: "payload_too_large",
        startedToolCount: 0,
        hook: "none",
        expected: { kind: "size", recovery: { kind: "payload-shrink", step: 0.5 } },
      },
      {
        failureKind: "payload_too_large",
        startedToolCount: 0,
        hook: "retry",
        expected: { kind: "size", recovery: { kind: "payload-shrink", step: 0.5 } },
      },
      {
        failureKind: "payload_too_large",
        startedToolCount: 0,
        hook: "end",
        expected: { kind: "size", recovery: { kind: "payload-shrink", step: 0.5 } },
      },
      { failureKind: "payload_too_large", startedToolCount: 1, hook: "none", expected: { kind: "seal", retryable: true, delayMs: 0, shrinkStep: "payload" } },
      {
        failureKind: "payload_too_large",
        startedToolCount: 1,
        hook: "retry",
        expected: { kind: "seal", retryable: true, delayMs: 1_500, shrinkStep: "payload" },
      },
      { failureKind: "payload_too_large", startedToolCount: 1, hook: "end", expected: { kind: "end", stopReason: "retry_exhausted" } },
      // context_overflow
      {
        failureKind: "context_overflow",
        startedToolCount: 0,
        hook: "none",
        expected: { kind: "size", recovery: { kind: "overflow-shrink", step: 0.6, compact: true } },
      },
      {
        failureKind: "context_overflow",
        startedToolCount: 0,
        hook: "retry",
        expected: { kind: "size", recovery: { kind: "overflow-shrink", step: 0.6, compact: true } },
      },
      {
        failureKind: "context_overflow",
        startedToolCount: 0,
        hook: "end",
        expected: { kind: "size", recovery: { kind: "overflow-shrink", step: 0.6, compact: true } },
      },
      { failureKind: "context_overflow", startedToolCount: 1, hook: "none", expected: { kind: "seal", retryable: true, delayMs: 0, shrinkStep: "overflow" } },
      {
        failureKind: "context_overflow",
        startedToolCount: 1,
        hook: "retry",
        expected: { kind: "seal", retryable: true, delayMs: 1_500, shrinkStep: "overflow" },
      },
      { failureKind: "context_overflow", startedToolCount: 1, hook: "end", expected: { kind: "end", stopReason: "retry_exhausted" } },
      // invalid_reasoning (base.reasoningStripped is already true, so strip ran already)
      { failureKind: "invalid_reasoning", startedToolCount: 0, hook: "none", expected: { kind: "end", stopReason: "error" } },
      { failureKind: "invalid_reasoning", startedToolCount: 0, hook: "retry", expected: { kind: "continue-interrupted", delayMs: 1_500 } },
      { failureKind: "invalid_reasoning", startedToolCount: 0, hook: "end", expected: { kind: "end", stopReason: "error" } },
      { failureKind: "invalid_reasoning", startedToolCount: 1, hook: "none", expected: { kind: "seal", retryable: true, delayMs: 0 } },
      { failureKind: "invalid_reasoning", startedToolCount: 1, hook: "retry", expected: { kind: "seal", retryable: true, delayMs: 1_500 } },
      { failureKind: "invalid_reasoning", startedToolCount: 1, hook: "end", expected: { kind: "end", stopReason: "retry_exhausted" } },
    ];
    // All 6 failure kinds x 2 started-tool states x 3 hook decisions.
    expect(cases).toHaveLength(6 * 2 * 3);
    for (const row of cases) {
      const hook = hooks[row.hook];
      expect(
        decideFailedAttempt({
          ...base,
          failureKind: row.failureKind,
          startedToolCount: row.startedToolCount,
          streamedToolCallCount: row.startedToolCount,
          ...(hook ? { hook } : {}),
        }),
        `${row.failureKind} started=${row.startedToolCount} hook=${row.hook}`,
      ).toEqual(row.expected);
    }
  });
});
