/**
 * Re-export core reasoning-effort helpers (version-agnostic id heuristics +
 * optional per-model `reasoningEffortChoices` override). The `./reasoning`
 * subpath is browser-safe (no native Node addons in its import graph).
 */

export {
  reasoningEffortChoicesForModel,
  reasoningEffortFromChoice,
  reasoningEffortToChoice,
  supportsReasoningEffort,
  REASONING_EFFORTS,
} from "@codepilot/config/reasoningEffort.js";
export type {
  ReasoningEffort,
  ReasoningEffortCaps,
  ReasoningEffortChoice,
} from "@codepilot/config/reasoningEffort.js";
