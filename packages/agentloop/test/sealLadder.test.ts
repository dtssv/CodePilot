import { describe, expect, it } from "vitest";
import { shrinkStepsFor } from "@codepilot/agentloop/agent-resume.js";
import { SealLadder } from "@codepilot/agentloop/agent-run/sealLadder.js";

describe("SealLadder", () => {
  it("backs off transient seals exponentially and clears the wait once taken", () => {
    const ladder = new SealLadder(() => 0.5);
    const first = ladder.recordSeal("transient", 0, 3, 1_000);
    expect(first).toEqual({ retryable: true, delayMs: 1_500 });
    expect(ladder.takeBackoffWaitMs(1_500)).toBe(1_000);
    expect(ladder.takeBackoffWaitMs(2_000)).toBe(0);

    const second = ladder.recordSeal("transient", 1, 3, 2_000);
    expect(second).toEqual({ retryable: true, delayMs: 3_000 });
    const third = ladder.recordSeal("transient", 2, 3, 3_000);
    expect(third).toEqual({ retryable: true, delayMs: 6_000 });
  });

  it("keeps the size-shrink ladder run-scoped across successful attempts", () => {
    const ladder = new SealLadder(() => 0.5);
    const steps = shrinkStepsFor("payload");
    ladder.recordSeal("payload_too_large", 0, 10, 1_000);
    expect(ladder.takeShrinkStep()).toEqual({ kind: "payload", step: steps[0] });

    ladder.resetSeals();
    ladder.recordSeal("payload_too_large", 0, 10, 2_000);
    expect(ladder.takeShrinkStep()).toEqual({ kind: "payload", step: steps[1] });

    ladder.recordSeal("payload_too_large", 0, 10, 3_000);
    expect(ladder.takeShrinkStep()).toEqual({ kind: "payload", step: steps[2] });
    const exhausted = ladder.recordSeal("payload_too_large", 0, 10, 4_000);
    expect(exhausted.retryable).toBe(false);
  });
});
