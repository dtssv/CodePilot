export type TranscriptRole = "user" | "assistant" | "tool" | "system";

export interface TranscriptEvent {
  role: TranscriptRole;
  content?: string;
  toolName?: string;
  toolResult?: string;
  error?: string;
  /** This entry is a summary that replaced earlier history. */
  compaction?: true;
}

export interface EvalUsage {
  /** Full-price prompt tokens only; see `promptTokensOf` for prompt size. */
  inputTokens: number;
  outputTokens: number;
  /** Prompt-cache reads / writes, when the provider reports them. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  /** Provider requests issued during the run (one per `request` event). */
  requests?: number;
  durationMs?: number;
  /** Estimated cost in USD. Absent when no price is known — never read as 0. */
  costUsd?: number;
}

/** Everything the provider read for these requests, cached or not. */
export function promptTokensOf(usage: EvalUsage): number {
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}

/** USD per million tokens. */
export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
  /** True when the provider's input count already includes cache reads
   * (OpenAI-style `prompt_tokens`); those are then billed at the cache rate. */
  inputIncludesCacheRead?: boolean;
}

export function estimateCostUsd(usage: EvalUsage, pricing: ModelPricing): number {
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const freshInput = pricing.inputIncludesCacheRead ? Math.max(0, usage.inputTokens - cacheRead) : usage.inputTokens;
  return (
    (freshInput * pricing.inputPerMTok +
      usage.outputTokens * pricing.outputPerMTok +
      cacheRead * (pricing.cacheReadPerMTok ?? pricing.inputPerMTok) +
      cacheWrite * (pricing.cacheWritePerMTok ?? pricing.inputPerMTok)) /
    1_000_000
  );
}
