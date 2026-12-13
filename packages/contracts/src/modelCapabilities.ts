/** Per-model capability metadata as a wire/domain contract: what the model
 * can accept and produce on the wire. Validation of user-supplied config
 * stays in core's zod schema; this is the structural type consumers depend
 * on. */

import type { ReasoningEffortChoice } from "./reasoningEffort.js";

export type ModelModality = "text" | "image" | "audio" | "video";

export interface ModelCapabilities {
  contextWindowMax?: number;
  contextWindow: number;
  modalities: ModelModality[];
  maxOutputTokens?: number;
  reasoningEffortChoices?: ReasoningEffortChoice[];
}

/** Fallback context window when neither config nor catalog knows the model. */
export const DEFAULT_MODEL_CONTEXT_WINDOW = 200_000;

/** Fallback max-output budget when neither config nor catalog knows the model. */
export const DEFAULT_MODEL_MAX_OUTPUT_TOKENS = 32_000;
