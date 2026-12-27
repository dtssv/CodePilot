import { describe, expect, it } from "vitest";
import { shrinkStepsFor } from "@codepilot/agentloop/agentResume.js";
import { SealState } from "../src/agent-run/stepDecision.js";

describe("SealState", () => {
  it("backs off transient seals exponentially and clears the wait once taken", () => {
    const state = new SealState(() => 0.5);
    const first = state.recordSeal("transient", 0, 3, 1_000);
    expect(first).toEqual({ retryable: true, delayMs: 1_500 });
    expect(state.takeBackoffWaitMs(1_500)).toBe(1_000);
    expect(state.takeBackoffWaitMs(2_000)).toBe(0);

    const second = state.recordSeal("transient", 1, 3, 2_000);
    expect(second).toEqual({ retryable: true, delayMs: 3_000 });
    const third = state.recordSeal("transient", 2, 3, 3_000);
    expect(third).toEqual({ retryable: true, delayMs: 6_000 });
  });

  it("keeps the size-shrink ladder run-scoped across successful attempts", () => {
    const state = new SealState(() => 0.5);
    const steps = shrinkStepsFor("payload");
    state.recordSeal("payload_too_large", 0, 10, 1_000);
    expect(state.takeShrinkStep()).toEqual({ kind: "payload", step: steps[0] });

    state.resetSeals();
    state.recordSeal("payload_too_large", 0, 10, 2_000);
    expect(state.takeShrinkStep()).toEqual({ kind: "payload", step: steps[1] });

    state.recordSeal("payload_too_large", 0, 10, 3_000);
    expect(state.takeShrinkStep()).toEqual({ kind: "payload", step: steps[2] });
    const exhausted = state.recordSeal("payload_too_large", 0, 10, 4_000);
    expect(exhausted.retryable).toBe(false);
  });
});
