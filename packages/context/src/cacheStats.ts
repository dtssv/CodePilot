// Cache-waste attribution: turns per-turn `cacheRead`/`cacheWrite` usage into
// an attributed, dollar-quantified view. Pure function over the turn stream —
// no timers or provider calls. Fail-soft: unknown model price → undefined cost
// (never a fabricated zero); the first turn is never waste.
//
// When a miss cannot be explained by idle expiry or model switch, the sent
// prefix bytes name the first changed region.

import { type CacheMissCause, firstSentPrefixChange, resolveCacheMissCause, type SentPrefixSnapshot } from "./cacheAttribution.js";
import { estimateCostUSD } from "./tokens.js";

export type { CacheMissCause } from "./cacheAttribution.js";

/** A single turn's cache-relevant usage, in model-reported tokens. */
export interface CacheTurn {
  /** Wall-clock time the turn's request was sent (ms epoch). */
  at: number;
  /** Model id used for this turn. */
  model: string;
  /** Input tokens billed at full price this turn. */
  input: number;
  /** Tokens served from cache this turn (0 when nothing hit). */
  cacheRead: number;
  /** Tokens written to the cache this turn (cache-create), if reported. */
  cacheWrite?: number | undefined;
  /**
   * True when the context legitimately changed just before this turn
   * (compaction ran, or a branch/new-task boundary). A re-bill here is
   * expected — new prompt content, not a broken cache — so it is NOT waste.
   */
  contextChanged?: boolean | undefined;
  /** Canonical sent-prefix snapshot captured from the wire request. */
  sentPrefix?: SentPrefixSnapshot | undefined;
}

interface CacheMiss {
  turnIndex: number;
  cause: CacheMissCause;
  /** Input tokens re-billed that a hit would have served from cache. */
  missedTokens: number;
  /** USD cost of the re-bill (undefined when the model is not priced). */
  missedCostUSD?: number | undefined;
  /** Idle gap before this turn (ms). */
  idleMs: number;
  /** First differing sent-prefix byte when the cause is a prefix rewrite. */
  breakOffset?: number | undefined;
  /** Region of the first sent-prefix change. */
  breakRegion?: "tools" | "system" | "history" | undefined;
  /** Optional artifact path written for a longer break diff. */
  breakDiffArtifact?: string | undefined;
}

export interface CacheWasteReport {
  misses: CacheMiss[];
  /** Total re-billed tokens attributed to a *fixable* miss (idle/model/unknown). */
  wastedTokens: number;
  /** Total USD of fixable waste (sum of priced misses). */
  wastedCostUSD: number;
  /** Count of turns whose re-bill was expected (context changed) — not waste. */
  expectedRebills: number;
  /** Aggregate cache hit rate over all turns: cacheRead / (cacheRead + input).
   * Undefined when no billable input was recorded — a rate over zero tokens
   * is not a measurement. This is the spec's hit-rate reporting dimension. */
  hitRate?: number | undefined;
  /** Totals the rate derives from, exposed so consumers never re-derive. */
  totalCacheReadTokens: number;
  totalInputTokens: number;
}

/**
 * Standard `ephemeral` cache lifetime (Anthropic default, 5m). A gap longer
 * than the TTL expires the previous turn's cached prefix; this is the 5m
 * fallback when no TTL is supplied.
 */
export const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

/**
 * Tokens below this are breakpoint-granularity noise, not a real miss: a cache
 * boundary never lands exactly on the token, so a hit still re-bills a small
 * remainder.
 */
export const CACHE_MISS_NOISE_FLOOR = 1024;

type AnalyzeCacheWasteOpts = {
  ttlMs?: number | undefined;
  /** When set, unknown breaks with a non-empty diff are written here. */
  writeBreakDiff?: ((text: string, hint: string) => Promise<string>) | undefined;
};

/**
 * Attribute each turn's re-billed input to a cause: idle_expiry (gap > ttlMs),
 * model_switch, cold_start (not waste), or unknown (likely prefix drift). A
 * `contextChanged` turn is an expected re-bill, never waste.
 */
export function analyzeCacheWaste(turns: readonly CacheTurn[], ttlMsOrOpts: number | AnalyzeCacheWasteOpts = DEFAULT_CACHE_TTL_MS): CacheWasteReport {
  const opts: AnalyzeCacheWasteOpts = typeof ttlMsOrOpts === "number" ? { ttlMs: ttlMsOrOpts } : ttlMsOrOpts;
  const ttlMs = opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const misses: CacheMiss[] = [];
  let wastedTokens = 0;
  let wastedCostUSD = 0;
  let expectedRebills = 0;
  let prev: CacheTurn | undefined;

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const idleMs = prev ? Math.max(0, t.at - prev.at) : 0;
    // UsageInfo invariant: `input` is the full-price (uncached) portion only —
    // it IS the re-billed amount by construction. (Before normalization the
    // subtraction of cacheRead double-discounted partial hits into invisible
    // waste for exclusive-reporting providers.)
    const rebilled = t.input;

    if (!prev) {
      if (rebilled > CACHE_MISS_NOISE_FLOOR) {
        misses.push({
          turnIndex: i,
          cause: "cold_start",
          missedTokens: 0,
          idleMs,
        });
      }
      prev = t;
      continue;
    }

    if (rebilled <= CACHE_MISS_NOISE_FLOOR) {
      prev = t;
      continue;
    }

    if (t.contextChanged) {
      expectedRebills++;
      prev = t;
      continue;
    }

    const change = prev.sentPrefix && t.sentPrefix ? firstSentPrefixChange(prev.sentPrefix, t.sentPrefix) : undefined;
    const verdict = resolveCacheMissCause({
      providerChanged: t.model !== prev.model,
      compacted: false,
      ...(change !== undefined ? { sentPrefixChange: change } : {}),
      idleExpired: idleMs > ttlMs,
    });
    const cause: CacheMissCause = verdict.cause;

    const missedCostUSD = estimateCostUSD(t.model, { input: rebilled });
    const miss: CacheMiss = {
      turnIndex: i,
      cause,
      missedTokens: rebilled,
      missedCostUSD,
      idleMs,
      ...(cause === "tools" || cause === "system" || cause === "history"
        ? { breakRegion: cause, ...(verdict.offset !== undefined ? { breakOffset: verdict.offset } : {}) }
        : {}),
    };

    misses.push(miss);
    wastedTokens += rebilled;
    wastedCostUSD += missedCostUSD ?? 0;
    prev = t;
  }

  let totalCacheReadTokens = 0;
  let totalInputTokens = 0;
  for (const t of turns) {
    totalCacheReadTokens += t.cacheRead;
    totalInputTokens += t.input;
  }
  const denominator = totalCacheReadTokens + totalInputTokens;
  const hitRate = denominator > 0 ? totalCacheReadTokens / denominator : undefined;
  return {
    misses,
    wastedTokens,
    wastedCostUSD,
    expectedRebills,
    hitRate,
    totalCacheReadTokens,
    totalInputTokens,
  };
}

/** Async variant that awaits break-diff artifact writes for prefix misses. */
export async function analyzeCacheWasteAsync(turns: readonly CacheTurn[], opts: AnalyzeCacheWasteOpts = {}): Promise<CacheWasteReport> {
  const ttlMs = opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const base = analyzeCacheWaste(turns, { ttlMs });
  if (!opts.writeBreakDiff) return base;

  for (const miss of base.misses) {
    if (miss.cause !== "unknown" && miss.cause !== "tools" && miss.cause !== "system" && miss.cause !== "history") {
      continue;
    }
    const prev = turns[miss.turnIndex - 1];
    const cur = turns[miss.turnIndex];
    if (!prev?.sentPrefix || !cur?.sentPrefix) continue;
    const change = firstSentPrefixChange(prev.sentPrefix, cur.sentPrefix);
    if (change.region === "append" || change.region === "none") continue;
    try {
      miss.breakDiffArtifact = await opts.writeBreakDiff(`${change.region} first differed at byte ${change.offset}`, `cache-break:turn-${miss.turnIndex}`);
    } catch {
      /* fail-soft */
    }
  }
  return base;
}
