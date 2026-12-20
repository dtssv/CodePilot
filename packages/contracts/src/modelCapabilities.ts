/** Per-model capability metadata as a wire/domain contract: what the model
 * can accept and produce on the wire. Validation of user-supplied config
 * stays in core's zod schema; this is the structural type consumers depend
 * on. */

import type { ReasoningEffortChoice } from "./reasoningEffort.js";

export type ModelModality = "text" | "image" | "audio" | "video";

/** Unit a tool-result truncation budget is measured in. */
export type ToolResultTruncationUnit = "chars" | "tokens";

/** Which part of an oversized result is preserved inline: `middle` keeps both
 * ends (head + tail), `tail` keeps only the head. */
export type ToolResultOmissionStrategy = "middle" | "tail";

/** Per-model retry budgets for transient transport failures. Each knob
 * overrides the matching provider constant; absent knobs keep the defaults.
 * Budgets are segmented because failure classes differ in cost: an unreachable
 * network outlasts any general allowance, and a timeout already burned minutes
 * before failing. */
export interface ModelRetryBudget {
  /** Total stream attempts including the first (body-phase general pool). */
  streamAttempts?: number;
  /** Unreachable-network (ENOTFOUND/ENETUNREACH/…) retry allowance. */
  unreachableRetries?: number;
  /** Timeout-classified failure retry allowance. */
  timeoutRetries?: number;
}

/** Per-model scope of the auto-compaction trigger. */
export interface ModelAutoCompactScope {
  /** Absolute token count at which auto-compaction triggers for this model,
   * replacing the fraction-derived trigger. Clamped to the usable window at
   * resolution time, so a declaration can never push compaction past what
   * fits. */
  triggerTokens?: number;
}

/** Per-turn aggregate inline budget for tool results. */
export interface ToolResultTruncationPolicy {
  unit: ToolResultTruncationUnit;
  budget: number;
  omission?: ToolResultOmissionStrategy;
}

/** Model-specific truncation guidance. Surfaces that cannot know a model's
 * budget leave this unset and the conservative default applies. */
export interface ModelTruncationPolicy {
  toolResults?: ToolResultTruncationPolicy;
}

export interface ModelCapabilities {
  contextWindowMax?: number;
  contextWindow: number;
  modalities: ModelModality[];
  maxOutputTokens?: number;
  reasoningEffortChoices?: ReasoningEffortChoice[];
  truncationPolicy?: ModelTruncationPolicy;
  retryBudget?: ModelRetryBudget;
  autoCompactScope?: ModelAutoCompactScope;
  /** Reference into the config's `instructionsTemplates` map: a model-specific
   * instructions template injected into the static system-prompt tier as a
   * model-sourced refinement section. Unknown refs resolve to nothing. */
  instructionsRef?: string;
}

/** Fallback context window when neither config nor catalog knows the model. */
export const DEFAULT_MODEL_CONTEXT_WINDOW = 200_000;

/** Fallback max-output budget when neither config nor catalog knows the model. */
export const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 32_000;
