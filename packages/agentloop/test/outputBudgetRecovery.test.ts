import { describe, expect, it } from "vitest";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";
import { OUTPUT_STARVED_TRUNCATION_RESUME, TRUNCATION_RESUME } from "@codepilot/agentloop/agent-resume.js";
import { ResumeLadder } from "@codepilot/agentloop/agent-run/resumePolicy.js";
import { decideStepOutcome } from "@codepilot/agentloop/agent-run/stepOutcome.js";

function input(overrides: Record<string, unknown> = {}) {
  return {
    deps: { config: {}, peekSteering: () => false } as unknown as AgentDeps,
    emit: async () => {},
    resumeLadder: new ResumeLadder(),
    interruptedForResume: false,
    steeredMidStream: false,
    finishReason: "max_tokens",
    sawError: null,
    toolCalls: [],
    toolScheduler: null,
    discardScheduler: async () => {},
    assistantText: [""],
    resumedText: "",
    outputBudgetRecoveryUsed: false,
    history: [],
    produced: [],
    sawToolCalls: false,
    lockToolsThisTurn: false,
    reachedTurnBudget: false,
    lastInputTokens: 0,
    sendMessages: [],
    providerTools: [],
    liveContext: undefined,
    wrapUpTrailingUser: undefined,
    ...overrides,
  };
}

describe("output-starved truncation recovery", () => {
  it("uses a one-shot reasoning-control override when max_tokens produced no visible output", async () => {
    const outcome = await decideStepOutcome(input());
    expect(outcome).toMatchObject({
      kind: "continue",
      pendingProviderResume: OUTPUT_STARVED_TRUNCATION_RESUME,
      disableReasoningForOutputRecovery: true,
      outputBudgetRecoveryUsed: true,
    });
  });

  it("does not spend the override again after the bounded recovery was used", async () => {
    const outcome = await decideStepOutcome(input({ outputBudgetRecoveryUsed: true }));
    expect(outcome).toMatchObject({
      kind: "continue",
      pendingProviderResume: TRUNCATION_RESUME,
    });
    expect(outcome).not.toHaveProperty("disableReasoningForOutputRecovery");
  });

  it("does not fall through to empty-stop resumes after the truncation ladder is exhausted", async () => {
    const resumeLadder = new ResumeLadder();
    for (let i = 0; i < 4; i++) resumeLadder.noteTruncated(true);
    const outcome = await decideStepOutcome(input({ resumeLadder, outputBudgetRecoveryUsed: true }));
    expect(outcome.kind).toBe("end");
  });

  it("keeps ordinary visible-text truncation on the normal continuation path", async () => {
    const outcome = await decideStepOutcome(input({ assistantText: ["partial answer"] }));
    expect(outcome).toMatchObject({
      kind: "continue",
      resumedTextAppend: "partial answer",
      pendingProviderResume: TRUNCATION_RESUME,
    });
    expect(outcome).not.toHaveProperty("disableReasoningForOutputRecovery");
  });
});
