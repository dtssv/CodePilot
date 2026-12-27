// estimateCostUsd pricing arithmetic: the cache-aware billing shapes decide
// whether eval cost reports are truthful — cache-inclusive input counting,
// fallback rates, and the negative-clamp are each money semantics.

import { describe, expect, it } from "vitest";

import { estimateCostUsd } from "../src/types.js";

const base = { inputTokens: 0, outputTokens: 0 };

describe("estimateCostUsd", () => {
  it("bills plain input/output at the per-million rates", () => {
    const cost = estimateCostUsd({ ...base, inputTokens: 1_000_000, outputTokens: 500_000 }, { inputPerMTok: 2, outputPerMTok: 8 });
    expect(cost).toBeCloseTo(2 + 4);
  });

  it("cache-inclusive input subtracts the cached share so it is not double-billed", () => {
    const cost = estimateCostUsd(
      { ...base, inputTokens: 1_000_000, cacheReadTokens: 400_000 },
      {
        inputPerMTok: 2,
        outputPerMTok: 8,
        cacheReadPerMTok: 0.2,
        inputIncludesCacheRead: true,
      },
    );
    // fresh 600k at full rate + 400k at cache rate
    expect(cost).toBeCloseTo((600_000 * 2) / 1e6 + (400_000 * 0.2) / 1e6);
  });

  it("non-inclusive input bills the full count regardless of cache reads", () => {
    const cost = estimateCostUsd({ ...base, inputTokens: 1_000_000, cacheReadTokens: 400_000 }, { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.2 });
    expect(cost).toBeCloseTo(2 + (400_000 * 0.2) / 1e6);
  });

  it("cache read exceeding input never goes negative — clamps at zero", () => {
    const cost = estimateCostUsd(
      { ...base, inputTokens: 100_000, cacheReadTokens: 500_000 },
      {
        inputPerMTok: 2,
        outputPerMTok: 8,
        cacheReadPerMTok: 0.2,
        inputIncludesCacheRead: true,
      },
    );
    expect(cost).toBeCloseTo((500_000 * 0.2) / 1e6);
  });

  it("cache rates fall back to the input rate when unpriced", () => {
    const cost = estimateCostUsd({ ...base, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }, { inputPerMTok: 3, outputPerMTok: 8 });
    expect(cost).toBeCloseTo(3 + 3);
  });

  it("absent cache counters bill nothing", () => {
    const cost = estimateCostUsd(
      { ...base, inputTokens: 1_000_000 },
      {
        inputPerMTok: 2,
        outputPerMTok: 8,
        cacheReadPerMTok: 0.1,
        cacheWritePerMTok: 4,
      },
    );
    expect(cost).toBeCloseTo(2);
  });
});
