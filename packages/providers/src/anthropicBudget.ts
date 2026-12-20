// Anthropic output/thinking budget controls. Kept separate from the network
// adapter so durable request manifests can reconstruct the exact resolution
// without instantiating a provider or repeating its constants.

import type { ReasoningWire } from "@codepilot/contracts/modelReasoning.js";
import type { ReasoningEffort } from "@codepilot/contracts/reasoningEffort.js";
import type { StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { budgetForEffort, headroomFor } from "./reasoningWire.js";
import { resolveOutputBudget, type OutputBudgetResolution } from "./outputBudget.js";

/** Anthropic requires budgeted thinking to use at least 1024 tokens. */
export const ANTHROPIC_MIN_THINKING_BUDGET = 1024;
/** Reserve enough room for visible text or complete tool arguments after thinking. */
export const ANTHROPIC_ANSWER_HEADROOM = 4096;
/** Historical adapter default when the caller did not request a total output ceiling. */
export const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096;

/**
 * Resolve the effective thinking budget from explicit budget / effort.
 * Returns 0 when thinking should stay off. The effort → budget table and the
 * per-model wire (catalog) live in `reasoningWire.ts` so Anthropic and Gemini
 * share one mapping.
 */
export function resolveThinkingBudget(
  thinkingBudget: number | undefined,
  reasoningEffort: ReasoningEffort | undefined,
  wire?: ReasoningWire,
): number {
  if (typeof thinkingBudget === "number") {
    return thinkingBudget > 0 ? Math.floor(thinkingBudget) : 0;
  }
  if (reasoningEffort) return budgetForEffort(reasoningEffort, wire);
  return 0;
}

export interface AnthropicOutputBudgetResolution extends OutputBudgetResolution {
  requestedThinkingBudget: number;
  answerHeadroom: number;
  minThinkingBudget: number;
  defaultMaxTokens: number;
}

/** Resolve the exact Anthropic output/thinking controls for one request. */
export function resolveAnthropicOutputBudget(
  opts: Pick<StreamChatOptions, "maxTokens" | "maxOutputTokens" | "thinkingBudget" | "reasoningEffort" | "reasoningWire">,
): AnthropicOutputBudgetResolution {
  const requestedThinkingBudget = resolveThinkingBudget(
    opts.thinkingBudget,
    opts.reasoningEffort,
    opts.reasoningWire,
  );
  const answerHeadroom = headroomFor(opts.reasoningWire, ANTHROPIC_ANSWER_HEADROOM);
  const resolution = resolveOutputBudget({
    requestedMaxTokens: opts.maxTokens,
    hardMaxOutputTokens: opts.maxOutputTokens,
    thinkingBudget: requestedThinkingBudget,
    defaultMaxTokens: ANTHROPIC_DEFAULT_MAX_TOKENS,
    answerHeadroom,
    minThinkingBudget: ANTHROPIC_MIN_THINKING_BUDGET,
  });
  return {
    ...resolution,
    requestedThinkingBudget,
    answerHeadroom,
    minThinkingBudget: ANTHROPIC_MIN_THINKING_BUDGET,
    defaultMaxTokens: ANTHROPIC_DEFAULT_MAX_TOKENS,
  };
}
