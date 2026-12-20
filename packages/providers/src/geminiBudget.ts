// Gemini output/thinking budget controls. Gemini's maxOutputTokens is a
// shared hard cutoff for thought tokens, function-call output, and visible
// response text; when a cap is known, the thinking budget must leave room for
// an actionable response instead of consuming the whole generation window.

import type { ReasoningWire } from "@codepilot/contracts/modelReasoning.js";
import type { ReasoningEffort } from "@codepilot/contracts/reasoningEffort.js";
import type { StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { budgetForEffort } from "./reasoningWire.js";

/** Reserve enough room for visible text or complete function-call arguments. */
export const GEMINI_ANSWER_HEADROOM = 4096;
/** Gemini accepts small positive thinking budgets; zero disables the config here. */
export const GEMINI_MIN_THINKING_BUDGET = 1;

/**
 * Resolve the effective Gemini thinking budget from an explicit budget or the
 * shared effort knob. Returns 0 when thinking should stay off (no config
 * emitted). Explicit budget wins; a 0/negative explicit budget disables.
 * The effort → budget table is shared with Anthropic (`reasoningWire.ts`).
 */
export function resolveGeminiThinkingBudget(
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

export interface GeminiOutputBudgetResolution {
  /** Effective total output ceiling; undefined means the request remains
   * unbounded client-side and the provider/model default applies. */
  maxTokens?: number;
  thinkingBudget: number;
  thinkingEnabled: boolean;
  maxTokensClampedToHardCap: boolean;
  thinkingBudgetClamped: boolean;
  thinkingDisabledForAnswerRoom: boolean;
  requestedThinkingBudget: number;
  answerHeadroom: number;
  minThinkingBudget: number;
  reasons: string[];
}

function positiveInt(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

/** Resolve Gemini's total output ceiling and thinking budget together. Unlike
 * Anthropic, Gemini historically has no adapter-invented default output cap:
 * when neither caller nor catalog supplies one, the request stays unbounded
 * client-side rather than imposing an arbitrary local window. */
export function resolveGeminiOutputBudget(
  opts: Pick<StreamChatOptions, "maxTokens" | "maxOutputTokens" | "thinkingBudget" | "reasoningEffort" | "reasoningWire">,
): GeminiOutputBudgetResolution {
  const requestedThinkingBudget = resolveGeminiThinkingBudget(
    opts.thinkingBudget,
    opts.reasoningEffort,
    opts.reasoningWire,
  );
  const requested = positiveInt(opts.maxTokens);
  const hardCap = positiveInt(opts.maxOutputTokens);
  let maxTokens = requested;
  let maxTokensClampedToHardCap = false;
  if (hardCap !== undefined && (maxTokens === undefined || maxTokens > hardCap)) {
    maxTokens = hardCap;
    maxTokensClampedToHardCap = true;
  }

  let thinkingBudget = requestedThinkingBudget;
  let thinkingBudgetClamped = false;
  let thinkingDisabledForAnswerRoom = false;
  const reasons: string[] = [];
  if (maxTokensClampedToHardCap) reasons.push("max_tokens_clamped_to_model_output_cap");

  if (maxTokens !== undefined && thinkingBudget >= GEMINI_MIN_THINKING_BUDGET) {
    const thinkingRoom = maxTokens - GEMINI_ANSWER_HEADROOM;
    if (thinkingRoom < GEMINI_MIN_THINKING_BUDGET) {
      thinkingBudget = 0;
      thinkingDisabledForAnswerRoom = true;
      reasons.push("thinking_disabled_no_answer_room");
    } else if (thinkingBudget > thinkingRoom) {
      thinkingBudget = thinkingRoom;
      thinkingBudgetClamped = true;
      reasons.push("thinking_budget_clamped_for_answer_room");
    }
  }

  return {
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    thinkingBudget,
    thinkingEnabled: thinkingBudget >= GEMINI_MIN_THINKING_BUDGET,
    maxTokensClampedToHardCap,
    thinkingBudgetClamped,
    thinkingDisabledForAnswerRoom,
    requestedThinkingBudget,
    answerHeadroom: GEMINI_ANSWER_HEADROOM,
    minThinkingBudget: GEMINI_MIN_THINKING_BUDGET,
    reasons,
  };
}
