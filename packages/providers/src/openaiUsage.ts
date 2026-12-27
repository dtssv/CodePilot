// OpenAI usage payload wire mapping: raw token-count JSON → UsageInfo.

import type { UsageInfo } from "@codepilot/contracts/blocks.js";

export type OpenAIUsagePayload = {
  prompt_tokens?: number | undefined;
  completion_tokens?: number | undefined;
  input_tokens?: number | undefined;
  output_tokens?: number | undefined;
  cached_tokens?: number | undefined;
  prompt_cache_hit_tokens?: number | undefined;
  cache_creation_input_tokens?: number | undefined;
  cache_read_input_tokens?: number | undefined;
  prompt_tokens_details?:
    | {
        cached_tokens?: number | undefined;
        cache_write_tokens?: number | undefined;
      }
    | undefined;
  input_tokens_details?:
    | {
        cached_tokens?: number | undefined;
        cache_write_tokens?: number | undefined;
      }
    | undefined;
};

/** Map provider usage → {@link UsageInfo}. OpenAI itself never reports a
 * separate cache-write count (first fill is just prompt_tokens); Anthropic-
 * style gateways and a few OpenAI-compat APIs do. */
export function mapOpenAIUsage(usage: OpenAIUsagePayload): UsageInfo {
  const rawInput = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  // Wire-dialect disambiguation: OpenAI-family fields (cached_tokens,
  // prompt_cache_hit_tokens, *_details.cached_tokens) count a SUBSET of an
  // inclusive prompt total — subtract to reach full-price-only input.
  // Anthropic-gateway fields (cache_read_input_tokens) report input already
  // exclusive — subtracting would double-discount.
  const inclusiveCached =
    usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens;
  const anthropicCached = usage.cache_read_input_tokens;
  const cached = inclusiveCached ?? anthropicCached;
  const cachedN = typeof cached === "number" ? cached : 0;
  const subtract = inclusiveCached !== undefined;
  const input = subtract ? Math.max(0, rawInput - cachedN) : rawInput;
  const info: UsageInfo = {
    input,
    output: usage.completion_tokens ?? usage.output_tokens ?? 0,
    // Inclusive dialects: the raw total is the prompt size. Exclusive
    // (anthropic-style): the total is the sum of the lanes.
    promptTokens: subtract ? rawInput : rawInput + cachedN + (usage.cache_creation_input_tokens ?? 0),
  };
  if (typeof cached === "number") info.cacheRead = cached;
  const written = usage.prompt_tokens_details?.cache_write_tokens ?? usage.input_tokens_details?.cache_write_tokens ?? usage.cache_creation_input_tokens;
  if (typeof written === "number" && written > 0) info.cacheWrite = written;
  return info;
}
