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
    expect(decideAttemptSizeRecovery(base)).toEqual({
      kind: "payload-shrink",
      step: 0.5,
    });
    expect(decideAttemptSizeRecovery({ ...base, payloadAttempt: 1 })).toEqual({
      kind: "payload-shrink",
      step: 0.3,
    });
    expect(decideAttemptSizeRecovery({ ...base, payloadAttempt: 2 })).toEqual({
      kind: "payload-shrink",
      step: 0.2,
    });
  });

  it("stops payload recovery when the ladder is spent", () => {
    expect(decideAttemptSizeRecovery({ ...base, payloadAttempt: 3 })).toEqual({
      kind: "none",
    });
  });

  it("compacts once on the first overflow when compaction is available", () => {
    expect(decideAttemptSizeRecovery({ ...base, failureKind: "context_overflow" })).toEqual({ kind: "overflow-shrink", step: 0.6, compact: true });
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

  it("stops overflow recovery after the shrink ladder is spent", () => {
    expect(
      decideAttemptSizeRecovery({
        ...base,
        failureKind: "context_overflow",
        overflowAttempt: 3,
        overflowCompacted: true,
      }),
    ).toEqual({ kind: "none" });
  });

  it("does not size-recover transient or fatal failures", () => {
    expect(decideAttemptSizeRecovery({ ...base, failureKind: "transient" })).toEqual({ kind: "none" });
    expect(decideAttemptSizeRecovery({ ...base, failureKind: "fatal" })).toEqual({ kind: "none" });
  });
});

describe("executeSizeRecovery overflow exhaustion", () => {
  it("does not retry after the overflow shrink ladder is spent", async () => {
    const messages = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "wire" }],
      },
    ];
    const state = {
      reasoningStripped: false,
      payloadAttempt: 0,
      overflowAttempt: 3,
      overflowCompacted: true,
    };

    const regenerated = await executeSizeRecovery({
      failureKind: "context_overflow",
      sawError: "context too long",
      state,
      prepareRegeneration: (async () => messages) as never,
      sendHardBudget: 12_000,
      emitAux: async () => undefined,
      emitAttempt: async () => undefined,
      attempt: 3,
      turnRetries: 6,
      emergencyCompactionEnabled: true,
      compactNow: undefined,
      transcript: {
        replaceHistory: () => undefined,
      } as never,
    });

    expect(regenerated).toBeUndefined();
  });
});
