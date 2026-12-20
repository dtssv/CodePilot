// Input-side output-ceiling fitting. The transcript shrink path tries to
// preserve the configured output budget; this is the final guard for fixed
// overhead (system layers, tool schemas, opaque native prefixes) or estimator
// error that still leaves less physical room than the requested output cap.

import type { InputFitResolution, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import {
  estimateMessagesTokens,
  estimateObjectTokens,
  estimateTokens,
} from "@codepilot/context/tokens.js";

const MIN_OUTPUT_TOKENS = 1;
const FIXED_SAFETY_TOKENS = 1_024;
const INPUT_SAFETY_RATIO = 0.1;

/** Estimate the complete semantic input of a provider request. System blocks
 * and the joined system prompt are two representations of the same channel, so
 * only one is counted. */
export function estimateProviderInputTokens(call: StreamChatOptions): number {
  let total = estimateMessagesTokens(call.messages);
  if (call.systemPromptBlocks && call.systemPromptBlocks.length > 0) {
    for (const block of call.systemPromptBlocks) total += estimateTokens(block);
  } else if (call.systemPrompt) {
    total += estimateTokens(call.systemPrompt);
  }
  if (call.tools && call.tools.length > 0) total += estimateObjectTokens(call.tools);
  if (call.nativePrefix) total += estimateObjectTokens(call.nativePrefix.items);
  if (call.responseFormat) total += estimateObjectTokens(call.responseFormat.schema);
  return total;
}

/** Fit the known output ceiling into the context window remaining after the
 * estimated input. Returns undefined when there is no known ceiling to fit;
 * providers with implicit/unknown output defaults are not given an invented
 * budget here. */
export function fitOutputBudgetToInput(
  call: StreamChatOptions,
  contextWindow: number | undefined,
): InputFitResolution | undefined {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  const candidate = call.maxTokens ?? call.maxOutputTokens;
  if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate <= 0) {
    return undefined;
  }
  const inputTokensEstimate = estimateProviderInputTokens(call);
  const safetyMarginTokens = Math.max(
    FIXED_SAFETY_TOKENS,
    Math.ceil(inputTokensEstimate * INPUT_SAFETY_RATIO),
  );
  const availableOutputTokens = contextWindow - inputTokensEstimate - safetyMarginTokens;
  const effectiveMaxTokens = Math.max(
    MIN_OUTPUT_TOKENS,
    Math.min(candidate, availableOutputTokens),
  );
  const maxTokensFittedToInput = effectiveMaxTokens < candidate;
  const reasons: string[] = [];
  if (maxTokensFittedToInput) reasons.push("max_tokens_fitted_to_remaining_context");
  if (availableOutputTokens < MIN_OUTPUT_TOKENS) reasons.push("input_exhausts_context_window");
  return {
    contextWindow,
    inputTokensEstimate,
    safetyMarginTokens,
    availableOutputTokens,
    ...(call.maxTokens !== undefined ? { requestedMaxTokens: call.maxTokens } : {}),
    effectiveMaxTokens,
    maxTokensFittedToInput,
    reasons,
  };
}
