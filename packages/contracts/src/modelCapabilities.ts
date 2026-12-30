/** Per-model capability metadata as a wire/domain contract: what the model
 * can accept and produce on the wire. Validation of user-supplied config
 * stays in core's zod schema; this is the structural type consumers depend
 * on. */

import type { ReasoningReplayPolicy } from "./chatProvider.js";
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
  streamAttempts?: number | undefined;
  /** Unreachable-network (ENOTFOUND/ENETUNREACH/…) retry allowance. */
  unreachableRetries?: number | undefined;
  /** Timeout-classified failure retry allowance. */
  timeoutRetries?: number | undefined;
}

/** Per-model scope of the auto-compaction trigger. */
export interface ModelAutoCompactScope {
  /** Absolute token count at which auto-compaction triggers for this model,
   * replacing the fraction-derived trigger. Clamped to the usable window at
   * resolution time, so a declaration can never push compaction past what
   * fits. */
  triggerTokens?: number | undefined;
}

/** Per-turn aggregate inline budget for tool results. */
export interface ToolResultTruncationPolicy {
  unit: ToolResultTruncationUnit;
  budget: number;
  /** Optional per-result ceiling in the same unit as `budget`; oversize
   * results are shrunk (and artifact-backed when possible) before the
   * aggregate pass. Defaults to a conservative token ceiling. */
  maxResult?: number | undefined;
  omission?: ToolResultOmissionStrategy | undefined;
}

/** Model-specific truncation guidance. Surfaces that cannot know a model's
 * budget leave this unset and the conservative default applies. */
export interface ModelTruncationPolicy {
  toolResults?: ToolResultTruncationPolicy | undefined;
}

export interface ModelCapabilities {
  contextWindowMax?: number | undefined;
  /** Absent when neither the catalog, the server, nor a local measurement
   * stated a window. Callers must not invent a default for compaction. */
  contextWindow?: number | undefined;
  modalities: ModelModality[];
  maxOutputTokens?: number | undefined;
  reasoningEffortChoices?: ReasoningEffortChoice[] | undefined;
  /** Optional per-model override for how assistant reasoning replays on later
   * requests. Gateways and model families on the same dialect can differ. */
  reasoningReplay?: ReasoningReplayPolicy | undefined;
  truncationPolicy?: ModelTruncationPolicy | undefined;
  retryBudget?: ModelRetryBudget | undefined;
  autoCompactScope?: ModelAutoCompactScope | undefined;
  /** Reference into the config's `instructionsTemplates` map: a model-specific
   * instructions template injected into the static system-prompt tier as a
   * model-sourced refinement section. Unknown refs resolve to nothing. */
  instructionsRef?: string | undefined;
}

/** Fallback context window when neither config nor catalog knows the model. */
export const DEFAULT_MODEL_CONTEXT_WINDOW = 200_000;

/** Fallback max-output budget when neither config nor catalog knows the model. */
export const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 32_000;
