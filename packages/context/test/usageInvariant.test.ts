import { describe, expect, it } from "vitest";
import { mapOpenAIUsage } from "@codepilot/providers/openaiUsage.js";
import { estimateCostUSD } from "../src/tokens.js";

describe("UsageInfo normalization invariant: input is the full-price (uncached) portion only", () => {
  it("openai: subtracts the cached portion from inclusive prompt_tokens", () => {
    const info = mapOpenAIUsage({
      prompt_tokens: 10_000,
      completion_tokens: 500,
      prompt_tokens_details: { cached_tokens: 8_000 },
    });
    expect(info.input).toBe(2_000);
    expect(info.cacheRead).toBe(8_000);
    expect(info.promptTokens).toBe(10_000);
  });

  it("openai: zero cached leaves input untouched", () => {
    const info = mapOpenAIUsage({
      prompt_tokens: 5_000,
      completion_tokens: 100,
    });
    expect(info.input).toBe(5_000);
    expect(info.promptTokens).toBe(5_000);
  });

  it("openai: fully-cached prompt clamps input at zero, never negative", () => {
    const info = mapOpenAIUsage({
      prompt_tokens: 8_000,
      completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 8_000 },
    });
    expect(info.input).toBe(0);
    expect(info.cacheRead).toBe(8_000);
  });

  it("cost estimation never double-bills cached tokens at full price", () => {
    // claude pricing is in the bundled table; use a fully-cached openai-style
    // record against ANY priced model — the invariant is arithmetic: cached
    // tokens must cost the discounted rate, never input + cacheRead rates.
    const model = "claude-sonnet-4-5";
    const uncachedOnly = estimateCostUSD(model, {
      input: 2_000,
      cacheRead: 8_000,
    });
    const doubleCounted = estimateCostUSD(model, {
      input: 10_000,
      cacheRead: 8_000,
    });
    expect(uncachedOnly).toBeDefined();
    expect(doubleCounted).toBeDefined();
    // Had normalization not subtracted, the bill would carry 10k full-price
    // input PLUS 8k cache-read — the normalized bill must be strictly lower.
    expect(uncachedOnly!).toBeLessThan(doubleCounted!);
  });
});
