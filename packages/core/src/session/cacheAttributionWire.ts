// Session-side wiring for cache-miss attribution: the event pipeline
// sees every usage/compaction event, so the tracker lives here keyed by host
// in a WeakMap — entries die with their session, no lifecycle management.
// On an attributed miss a durable system_notice lands in the transcript:
// post-hoc debugging can always answer "why did the cache collapse" from the
// session's own history, which is what "可归因" means operationally.
// @module session/cacheAttributionWire

import { createHash } from "node:crypto";

import { CacheAttributionTracker, type CacheMissCause } from "@codepilot/agentloop/cacheAttribution.js";

interface WireState {
  tracker: CacheAttributionTracker;
  compactedSinceLastTurn: boolean;
  lastUsageAt?: number;
}

// WeakMap keyed by host: attribution state is session-scoped by construction
// and must never keep a disposed session alive.
const states = new WeakMap<object, WireState>();

/** Anthropic explicit cache TTL is 5 minutes; implicit caches evict on a
 * similar order. Conservative single default — provider-specific refinement
 * is a documented residual, not a correctness issue (ttl is the LAST cause
 * checked, so a wrong TTL only re-labels between ttl/unexplained). */
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

function stateFor(host: object): WireState {
  let st = states.get(host);
  if (!st) {
    st = { tracker: new CacheAttributionTracker(DEFAULT_CACHE_TTL_MS), compactedSinceLastTurn: false };
    states.set(host, st);
  }
  return st;
}

function hashText(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/** Mark the transcript rewrite: the next usage event's miss is explained. */
export function noteCompactionForCacheAttribution(host: object): void {
  stateFor(host).compactedSinceLastTurn = true;
}

interface CacheAttributionOutcome {
  miss: boolean;
  cause?: CacheMissCause;
  detail: string;
}

/** Feed one completed provider turn (a non-rollup usage event) into the
 * tracker. Pure signal computation — the caller decides how to surface a
 * miss. */
export function recordTurnForCacheAttribution(
  host: object,
  signals: {
    usage: { input: number; cacheRead?: number; cacheWrite?: number };
    providerKey: string;
    systemPromptText?: string;
    toolNames?: readonly string[];
  },
): CacheAttributionOutcome {
  const st = stateFor(host);
  const now = Date.now();
  const turnGapMs = st.lastUsageAt === undefined ? 0 : now - st.lastUsageAt;
  st.lastUsageAt = now;
  const compacted = st.compactedSinceLastTurn;
  st.compactedSinceLastTurn = false;
  return st.tracker.recordTurn({
    usage: signals.usage,
    compactedSinceLastTurn: compacted,
    turnGapMs,
    providerKey: signals.providerKey,
    ...(signals.systemPromptText !== undefined ? { systemHash: hashText(signals.systemPromptText) } : {}),
    ...(signals.toolNames !== undefined ? { toolsHash: hashText([...signals.toolNames].sort().join(",")) } : {}),
  });
}
