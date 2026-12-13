import { describe, expect, it } from "vitest";
import { decideAttemptFailureRecovery } from "@codepilot/agentloop/agent-run/attemptRecovery.js";

const base = {
  failureKind: "transient" as const,
  attempt: 0,
  turnRetries: 3,
  streamedToolCallCount: 0,
  partialText: "partial answer",
  interruptResumes: 0,
  random: () => 0.5,
};

describe("decideAttemptFailureRecovery", () => {
  it("ends immediately for non-transient failures", () => {
    expect(decideAttemptFailureRecovery({ ...base, failureKind: "fatal" })).toEqual({ kind: "end" });
    expect(decideAttemptFailureRecovery({ ...base, failureKind: "context_overflow" })).toEqual({ kind: "end" });
    expect(decideAttemptFailureRecovery({ ...base, failureKind: "payload_too_large" })).toEqual({ kind: "end" });
  });

  it("ends when the retry budget is spent", () => {
    expect(decideAttemptFailureRecovery({ ...base, attempt: 3 })).toEqual({ kind: "end" });
  });

  it("continues partial visible text when no tool call was streamed", () => {
    expect(decideAttemptFailureRecovery(base)).toEqual({
      kind: "continue-interrupted",
      delayMs: 1_500,
    });
  });

  it("regenerates when any tool call was streamed", () => {
    expect(decideAttemptFailureRecovery({ ...base, streamedToolCallCount: 1 })).toEqual({
      kind: "regenerate",
      delayMs: 1_500,
    });
  });

  it("regenerates when there is no visible partial text", () => {
    expect(decideAttemptFailureRecovery({ ...base, partialText: "  \n" })).toEqual({
      kind: "regenerate",
      delayMs: 1_500,
    });
  });

  it("regenerates after the continuation budget is spent", () => {
    expect(decideAttemptFailureRecovery({ ...base, interruptResumes: 3 })).toEqual({
      kind: "regenerate",
      delayMs: 1_500,
    });
  });

  it("uses exponential backoff and honours retryAfter as a floor", () => {
    expect(decideAttemptFailureRecovery({ ...base, attempt: 1 })).toMatchObject({
      kind: "continue-interrupted",
      delayMs: 3_000,
    });
    expect(
      decideAttemptFailureRecovery({ ...base, attempt: 1, retryAfterMs: 5_000 }),
    ).toMatchObject({ delayMs: 5_000 });
  });

  it("caps the exponential component before applying the retryAfter floor", () => {
    expect(decideAttemptFailureRecovery({ ...base, attempt: 10, turnRetries: 20 })).toMatchObject({
      delayMs: 8_000,
    });
    expect(
      decideAttemptFailureRecovery({
        ...base,
        attempt: 10,
        turnRetries: 20,
        retryAfterMs: 70_000,
      }),
    ).toMatchObject({ delayMs: 60_000 });
  });
});
