// Cache-miss attribution: when a prompt-cache read collapses between
// consecutive turns, the operator must be able to answer WHY — system prompt
// drift, tool-schema drift, history rewrite (compaction), provider behavior,
// or natural TTL eviction. The tracker is a pure per-session state machine:
// feed it one signal set per completed turn, it decides whether a miss
// happened and attributes the cause in physical-priority order. No I/O, no
// provider knowledge beyond the injected TTL — every rule is testable.
// @module agent/cacheAttribution

interface CacheTurnSignals {
  usage: { input: number; cacheRead?: number; cacheWrite?: number };
  /** Compaction rewrote the transcript since the previous turn — the cache
   * prefix is definitionally busted, the miss is expected and explained. */
  compactedSinceLastTurn: boolean;
  /** Wall-clock gap since the previous turn ended — the evidence for TTL
   * eviction when nothing else changed. */
  turnGapMs: number;
  /** provider+model identity: a switch invalidates every cache implicitly. */
  providerKey: string;
  /** Content hashes of the system prompt and tool schemas actually sent.
   * Optional: when absent, those causes simply cannot be attributed. */
  systemHash?: string;
  toolsHash?: string;
}

export type CacheMissCause =
  | "cold"        // first turn ever — nothing was cached yet, by definition
  | "compaction"  // transcript rewrite busted the prefix
  | "provider"    // provider/model switch invalidated everything
  | "system"      // system prompt content drifted
  | "tools"       // tool schema set drifted
  | "ttl"         // nothing changed but the eviction window elapsed
  | "unexplained" // a real miss with no evidenced cause — the interesting case
  ;

interface CacheAttribution {
  miss: boolean;
  cause?: CacheMissCause;
  detail: string;
}

/** Below this input size caching barely engages; a "miss" there is noise. */
const MIN_CACHEABLE_INPUT = 1024;
/** Hit-ratio collapse threshold: reading less than this fraction of the
 * previously written cache means the prefix is effectively gone. */
const MISS_RATIO = 0.2;

export class CacheAttributionTracker {
  private last:
    | {
        cacheWrite: number;
        input: number;
        providerKey: string;
        systemHash?: string;
        toolsHash?: string;
      }
    | undefined;

  constructor(
    /** Provider cache TTL in ms (Anthropic explicit: 5 min default; implicit
     * caches evict on their own schedule — pass the best-known number). */
    private readonly cacheTtlMs: number,
  ) {}

  recordTurn(s: CacheTurnSignals): CacheAttribution {
    const cacheRead = s.usage.cacheRead ?? 0;
    const cacheWrite = s.usage.cacheWrite ?? 0;
    const prev = this.last;
    this.last = {
      cacheWrite,
      input: s.usage.input,
      providerKey: s.providerKey,
      ...(s.systemHash !== undefined ? { systemHash: s.systemHash } : {}),
      ...(s.toolsHash !== undefined ? { toolsHash: s.toolsHash } : {}),
    };

    if (!prev) {
      return { miss: false, detail: "first turn — cache cold by definition" };
    }

    // A miss requires something worth reading: the previous turn must have
    // written cache, and this turn's prompt must be large enough to hit it.
    // The floor measures the WHOLE prompt, not the full-price lane: on a
    // genuine cache-miss turn the re-billed bulk lands in cacheWrite while
    // `input` collapses to the uncached remainder, so an input-only floor
    // would exempt exactly the misses worth attributing.
    const promptTotal = s.usage.input + (s.usage.cacheRead ?? 0) + (s.usage.cacheWrite ?? 0);
    const expectedHit = prev.cacheWrite >= MIN_CACHEABLE_INPUT && promptTotal >= MIN_CACHEABLE_INPUT;
    if (!expectedHit) {
      return { miss: false, detail: "below cacheable-input floor — hit expectation does not apply" };
    }
    const hitRatio = cacheRead / prev.cacheWrite;
    if (hitRatio >= MISS_RATIO) {
      return { miss: false, detail: `cache warm (hit ratio ${hitRatio.toFixed(2)})` };
    }

    // Miss confirmed. Attribute in physical-priority order: each earlier
    // cause invalidates the prefix independently of the later ones.
    if (s.providerKey !== prev.providerKey) {
      return { miss: true, cause: "provider", detail: `provider/model switched (${prev.providerKey} → ${s.providerKey}) — cache namespace invalidated` };
    }
    if (s.compactedSinceLastTurn) {
      return { miss: true, cause: "compaction", detail: "transmission-prefix rewrite by compaction since last turn — miss is expected and correct" };
    }
    if (s.systemHash !== undefined && prev.systemHash !== undefined && s.systemHash !== prev.systemHash) {
      return { miss: true, cause: "system", detail: "system prompt content drifted — stable-prefix invariant broken" };
    }
    if (s.toolsHash !== undefined && prev.toolsHash !== undefined && s.toolsHash !== prev.toolsHash) {
      return { miss: true, cause: "tools", detail: "tool schema set drifted — prefix invalidated at the tool block" };
    }
    if (s.turnGapMs >= this.cacheTtlMs) {
      return { miss: true, cause: "ttl", detail: `turn gap ${Math.round(s.turnGapMs / 1000)}s exceeded cache TTL ${Math.round(this.cacheTtlMs / 1000)}s — natural eviction, no drift` };
    }
    return {
      miss: true,
      cause: "unexplained",
      detail: `cache read collapsed to ${cacheRead} of ${prev.cacheWrite} written with no evidenced cause — investigate provider behavior`,
    };
  }
}
