import { describe, expect, it } from "vitest";
import { clampExplicitMaxTokensToHardCap, resolveOutputBudget } from "@codepilot/providers/outputBudget.js";

const base = {
  defaultMaxTokens: 4096,
  answerHeadroom: 4096,
  minThinkingBudget: 1024,
};

describe("resolveOutputBudget", () => {
  it("clamps thinking inside an explicit total output ceiling", () => {
    const resolved = resolveOutputBudget({
      ...base,
      requestedMaxTokens: 32_000,
      thinkingBudget: 32_000,
    });
    expect(resolved).toMatchObject({
      maxTokens: 32_000,
      thinkingBudget: 27_904,
      thinkingEnabled: true,
      thinkingBudgetClamped: true,
      thinkingDisabledForAnswerRoom: false,
    });
    expect(resolved.reasons).toContain("thinking_budget_clamped_for_answer_room");
  });

  it("preserves the legacy expansion only when no total ceiling was requested", () => {
    const resolved = resolveOutputBudget({
      ...base,
      thinkingBudget: 24_000,
    });
    expect(resolved).toMatchObject({
      maxTokens: 28_096,
      thinkingBudget: 24_000,
      thinkingEnabled: true,
      thinkingBudgetClamped: false,
    });
  });

  it("uses a known model hard cap as the outer bound", () => {
    const resolved = resolveOutputBudget({
      ...base,
      hardMaxOutputTokens: 32_000,
      thinkingBudget: 32_000,
    });
    expect(resolved).toMatchObject({
      maxTokens: 32_000,
      thinkingBudget: 27_904,
      maxTokensClampedToHardCap: true,
      thinkingBudgetClamped: true,
    });
  });

  it("disables thinking when the total ceiling cannot hold both minimum thinking and answer room", () => {
    const resolved = resolveOutputBudget({
      ...base,
      requestedMaxTokens: 4096,
      thinkingBudget: 24_000,
    });
    expect(resolved).toMatchObject({
      maxTokens: 4096,
      thinkingBudget: 0,
      thinkingEnabled: false,
      thinkingDisabledForAnswerRoom: true,
    });
    expect(resolved.reasons).toContain("thinking_disabled_no_answer_room");
  });

  it("does not invent thinking for ordinary requests", () => {
    const resolved = resolveOutputBudget({
      ...base,
      requestedMaxTokens: 8192,
    });
    expect(resolved).toMatchObject({
      maxTokens: 8192,
      thinkingBudget: 0,
      thinkingEnabled: false,
      thinkingBudgetClamped: false,
    });
  });

  it("clamps only explicit OpenAI-style ceilings to hard model metadata", () => {
    expect(clampExplicitMaxTokensToHardCap(64_000, 32_000)).toBe(32_000);
    expect(clampExplicitMaxTokensToHardCap(16_000, 32_000)).toBe(16_000);
    expect(clampExplicitMaxTokensToHardCap(undefined, 32_000)).toBeUndefined();
  });
});
