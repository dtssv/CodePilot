// Cache-waste attribution: turns per-turn `cacheRead`/`cacheWrite` usage into
// an attributed, dollar-quantified view. Pure function over the turn stream —
// no timers or provider calls. Fail-soft: unknown model price → undefined cost
// (never a fabricated zero); the first turn is never waste.
//
 // When a miss cannot be explained by idle expiry or model switch, optional
 // prompt-shape hashes (system / tools / cache-control / per-tool) narrow the
 // cause to a specific tool description drift and can emit a short diff into
 // the session artifact store.

import { createHash } from "node:crypto";
import { estimateCostUSD } from "./tokens.js";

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
  cacheWrite?: number;
  /**
   * True when the context legitimately changed just before this turn
   * (compaction ran, or a branch/new-task boundary). A re-bill here is
   * expected — new prompt content, not a broken cache — so it is NOT waste.
   */
  contextChanged?: boolean;
  /** Hash of the static system-prompt prefix (when known). */
  systemHash?: string;
  /** Hash of the ordered tool schema table. */
  toolsHash?: string;
  /** Hash of cache-control / breakpoint placement. */
  cacheControlHash?: string;
  /** Ordered tool names for the turn. */
  toolNames?: string[];
  /** Per-tool content hashes (name → hash of description+schema). */
  perToolHashes?: Record<string, string>;
  /** Character count of the system prefix (diagnostic). */
  systemCharCount?: number;
}

export type CacheMissCause =
  | "idle_expiry" // the gap since the previous turn exceeded the cache TTL
  | "model_switch" // a different model than the previous turn → different cache
  | "cold_start" // first cacheable turn; nothing to reuse yet (not billed as waste)
  | "unknown"; // a miss we cannot attribute to idle/model (e.g. prefix drift)

interface CacheMiss {
  turnIndex: number;
  cause: CacheMissCause;
  /** Input tokens re-billed that a hit would have served from cache. */
  missedTokens: number;
  /** USD cost of the re-bill (undefined when the model is not priced). */
  missedCostUSD?: number;
  /** Idle gap before this turn (ms). */
  idleMs: number;
  /** When cause is unknown, which prompt-shape field(s) changed vs previous. */
  breakFields?: string[];
  /** Human-readable per-tool hash diffs (name listed when its hash changed). */
  toolBreaks?: string[];
  /** Optional artifact path written for a longer break diff. */
  breakDiffArtifact?: string;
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
  hitRate?: number;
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

/** Stable short hash for prompt-shape fingerprints. */
export function hashPromptPart(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function diffBreakFields(
  prev: CacheTurn,
  next: CacheTurn,
): { fields: string[]; toolBreaks: string[]; diffText: string } {
  const fields: string[] = [];
  const toolBreaks: string[] = [];
  const lines: string[] = [];
  const check = (name: string, a?: string, b?: string) => {
    if (a !== undefined && b !== undefined && a !== b) {
      fields.push(name);
      lines.push(`${name}: ${a} → ${b}`);
    }
  };
  check("systemHash", prev.systemHash, next.systemHash);
  check("toolsHash", prev.toolsHash, next.toolsHash);
  check("cacheControlHash", prev.cacheControlHash, next.cacheControlHash);
  if (
    prev.systemCharCount !== undefined &&
    next.systemCharCount !== undefined &&
    prev.systemCharCount !== next.systemCharCount
  ) {
    fields.push("systemCharCount");
    lines.push(
      `systemCharCount: ${prev.systemCharCount} → ${next.systemCharCount}`,
    );
  }
  if (prev.toolNames && next.toolNames) {
    const a = prev.toolNames.join(",");
    const b = next.toolNames.join(",");
    if (a !== b) {
      fields.push("toolNames");
      lines.push(`toolNames: ${a} → ${b}`);
    }
  }
  const prevTools = prev.perToolHashes ?? {};
  const nextTools = next.perToolHashes ?? {};
  const names = new Set([...Object.keys(prevTools), ...Object.keys(nextTools)]);
  for (const name of [...names].sort()) {
    const a = prevTools[name];
    const b = nextTools[name];
    if (a !== b) {
      toolBreaks.push(name);
      lines.push(`tool:${name}: ${a ?? "(missing)"} → ${b ?? "(missing)"}`);
    }
  }
  if (toolBreaks.length > 0 && !fields.includes("perToolHashes")) {
    fields.push("perToolHashes");
  }
  return { fields, toolBreaks, diffText: lines.join("\n") };
}

type AnalyzeCacheWasteOpts = {
  ttlMs?: number;
  /** When set, unknown breaks with a non-empty diff are written here. */
  writeBreakDiff?: (text: string, hint: string) => Promise<string>;
};

/**
 * Attribute each turn's re-billed input to a cause: idle_expiry (gap > ttlMs),
 * model_switch, cold_start (not waste), or unknown (likely prefix drift). A
 * `contextChanged` turn is an expected re-bill, never waste.
 */
export function analyzeCacheWaste(
  turns: readonly CacheTurn[],
  ttlMsOrOpts: number | AnalyzeCacheWasteOpts = DEFAULT_CACHE_TTL_MS,
): CacheWasteReport {
  const opts: AnalyzeCacheWasteOpts =
    typeof ttlMsOrOpts === "number" ? { ttlMs: ttlMsOrOpts } : ttlMsOrOpts;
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
        misses.push({ turnIndex: i, cause: "cold_start", missedTokens: 0, idleMs });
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

    let cause: CacheMissCause;
    if (idleMs > ttlMs) cause = "idle_expiry";
    else if (t.model !== prev.model) cause = "model_switch";
    else cause = "unknown";

    const missedCostUSD = estimateCostUSD(t.model, { input: rebilled });
    const miss: CacheMiss = {
      turnIndex: i,
      cause,
      missedTokens: rebilled,
      missedCostUSD,
      idleMs,
    };

    if (cause === "unknown") {
      const { fields, toolBreaks, diffText } = diffBreakFields(prev, t);
      if (fields.length > 0) miss.breakFields = fields;
      if (toolBreaks.length > 0) miss.toolBreaks = toolBreaks;
      if (diffText && opts.writeBreakDiff) {
        // Fire-and-forget is awkward in a sync function — callers that need
        // the artifact should use analyzeCacheWasteAsync.
        void opts.writeBreakDiff(diffText, `cache-break:turn-${i}`).then(
          (ref) => {
            miss.breakDiffArtifact = ref;
          },
          () => undefined,
        );
      }
    }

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
  return { misses, wastedTokens, wastedCostUSD, expectedRebills, hitRate, totalCacheReadTokens, totalInputTokens };
}

/** Async variant that awaits break-diff artifact writes for unknown misses. */
export async function analyzeCacheWasteAsync(
  turns: readonly CacheTurn[],
  opts: AnalyzeCacheWasteOpts = {},
): Promise<CacheWasteReport> {
  const ttlMs = opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const base = analyzeCacheWaste(turns, { ttlMs });
  if (!opts.writeBreakDiff) return base;

  for (const miss of base.misses) {
    if (miss.cause !== "unknown") continue;
    const prev = turns[miss.turnIndex - 1];
    const cur = turns[miss.turnIndex];
    if (!prev || !cur) continue;
    const { diffText } = diffBreakFields(prev, cur);
    if (!diffText) continue;
    try {
      miss.breakDiffArtifact = await opts.writeBreakDiff(
        diffText,
        `cache-break:turn-${miss.turnIndex}`,
      );
    } catch {
      /* fail-soft */
    }
  }
  return base;
}
