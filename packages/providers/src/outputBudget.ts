// Joint resolution of generation output caps and budgeted thinking. The
// provider `max_tokens` value is a shared ceiling: reasoning, visible answer,
// and tool-call arguments all consume it. Resolving the two controls together
// is what prevents thinking from exhausting the response before anything
// actionable can be emitted.

export interface OutputBudgetInput {
  /** Caller-requested total output ceiling (`maxTokens`). */
  requestedMaxTokens?: number | undefined;
  /** Model/provider hard output ceiling, when known. */
  hardMaxOutputTokens?: number | undefined;
  /** Requested thinking budget in tokens; values below the provider minimum mean off. */
  thinkingBudget?: number | undefined;
  /** Provider default total output ceiling when the caller did not set one. */
  defaultMaxTokens: number;
  /** Tokens reserved for visible text / tool-call arguments after thinking. */
  answerHeadroom: number;
  /** Minimum budget accepted by the provider when thinking is enabled. */
  minThinkingBudget: number;
}

export interface OutputBudgetResolution {
  maxTokens: number;
  thinkingBudget: number;
  thinkingEnabled: boolean;
  maxTokensClampedToHardCap: boolean;
  thinkingBudgetClamped: boolean;
  thinkingDisabledForAnswerRoom: boolean;
  reasons: string[];
}

function positiveInt(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/**
 * Resolve a coherent total-output/thinking pair.
 *
 * `requestedMaxTokens` is a total ceiling, not an answer-only target: user
 * configuration must not be silently exceeded to make room for hidden tokens.
 * When no total ceiling is requested, the legacy provider default is raised
 * just enough to fit the requested thinking plus answer headroom, then the
 * model hard cap (when known) bounds the result. If the final ceiling cannot
 * hold the requested thinking and still leave answer room, thinking is
 * clamped; below the provider minimum it is disabled rather than producing a
 * wire request the provider must reject or a response with no visible channel.
 */
export function resolveOutputBudget(input: OutputBudgetInput): OutputBudgetResolution {
  const requested = positiveInt(input.requestedMaxTokens);
  const hardCap = positiveInt(input.hardMaxOutputTokens);
  const thinking = positiveInt(input.thinkingBudget) ?? 0;
  const defaultMax = positiveInt(input.defaultMaxTokens) ?? 1;
  const answerHeadroom = Math.max(1, Math.floor(input.answerHeadroom));
  const minThinking = Math.max(1, Math.floor(input.minThinkingBudget));

  const wantsThinking = thinking >= minThinking;
  const defaultCeiling = wantsThinking ? Math.max(defaultMax, thinking + answerHeadroom) : defaultMax;
  let maxTokens = requested ?? defaultCeiling;
  let maxTokensClampedToHardCap = false;
  if (hardCap !== undefined && maxTokens > hardCap) {
    maxTokens = hardCap;
    maxTokensClampedToHardCap = true;
  }
  maxTokens = Math.max(1, maxTokens);

  let effectiveThinking = thinking;
  let thinkingBudgetClamped = false;
  let thinkingDisabledForAnswerRoom = false;
  const reasons: string[] = [];
  if (maxTokensClampedToHardCap) reasons.push("max_tokens_clamped_to_model_output_cap");

  if (wantsThinking) {
    const thinkingRoom = maxTokens - answerHeadroom;
    if (thinkingRoom < minThinking) {
      effectiveThinking = 0;
      thinkingDisabledForAnswerRoom = true;
      reasons.push("thinking_disabled_no_answer_room");
    } else if (effectiveThinking > thinkingRoom) {
      effectiveThinking = thinkingRoom;
      thinkingBudgetClamped = true;
      reasons.push("thinking_budget_clamped_for_answer_room");
    }
  }

  const thinkingEnabled = effectiveThinking >= minThinking;
  return {
    maxTokens,
    thinkingBudget: effectiveThinking,
    thinkingEnabled,
    maxTokensClampedToHardCap,
    thinkingBudgetClamped,
    thinkingDisabledForAnswerRoom,
    reasons,
  };
}
/** Clamp an explicit OpenAI-style output ceiling to model metadata without
 * inventing a ceiling when the caller left the provider default in place. */
export function clampExplicitMaxTokensToHardCap(requestedMaxTokens: number | undefined, hardMaxOutputTokens: number | undefined): number | undefined {
  const requested = positiveInt(requestedMaxTokens);
  if (requested === undefined) return undefined;
  const hardCap = positiveInt(hardMaxOutputTokens);
  return hardCap === undefined ? requested : Math.min(requested, hardCap);
}
