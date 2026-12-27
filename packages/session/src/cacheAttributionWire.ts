// Session-side wiring for cache-miss attribution. The event pipeline sees
// every usage/compaction event and the last wire request, so the tracker
// lives here keyed by host in a WeakMap.

import { CacheAttributionTracker, serializeSentPrefix, type CacheMissCause, type SentPrefixSnapshot } from "@codepilot/context/cacheAttribution.js";

interface WireState {
  tracker: CacheAttributionTracker;
  compactedSinceLastTurn: boolean;
  lastUsageAt?: number | undefined;
  lastSentPrefix?: SentPrefixSnapshot | undefined;
}

const states = new WeakMap<object, WireState>();

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

function stateFor(host: object): WireState {
  let st = states.get(host);
  if (!st) {
    st = {
      tracker: new CacheAttributionTracker(DEFAULT_CACHE_TTL_MS),
      compactedSinceLastTurn: false,
    };
    states.set(host, st);
  }
  return st;
}

export function noteCompactionForCacheAttribution(host: object): void {
  stateFor(host).compactedSinceLastTurn = true;
}

export function noteSentPrefixForCacheAttribution(
  host: object,
  request: {
    tools?: unknown | undefined;
    systemPrompt?: unknown | undefined;
    systemPromptBlocks?: unknown | undefined;
    messages?: unknown | undefined;
  },
): SentPrefixSnapshot {
  const snapshot = serializeSentPrefix({
    tools: request.tools ?? [],
    system: {
      systemPrompt: request.systemPrompt ?? "",
      systemPromptBlocks: request.systemPromptBlocks ?? [],
    },
    messages: request.messages ?? [],
  });
  stateFor(host).lastSentPrefix = snapshot;
  return snapshot;
}

export function lastSentPrefixForCacheAttribution(host: object): SentPrefixSnapshot | undefined {
  return stateFor(host).lastSentPrefix;
}

interface CacheAttributionOutcome {
  miss: boolean;
  cause?: CacheMissCause | undefined;
  detail: string;
  offset?: number | undefined;
}

export function recordTurnForCacheAttribution(
  host: object,
  signals: {
    usage: {
      input: number;
      cacheRead?: number | undefined;
      cacheWrite?: number | undefined;
    };
    providerKey: string;
    sentPrefix?: SentPrefixSnapshot | undefined;
  },
): CacheAttributionOutcome {
  const st = stateFor(host);
  const now = Date.now();
  const turnGapMs = st.lastUsageAt === undefined ? 0 : now - st.lastUsageAt;
  st.lastUsageAt = now;
  const compacted = st.compactedSinceLastTurn;
  st.compactedSinceLastTurn = false;
  const sentPrefix = signals.sentPrefix ?? st.lastSentPrefix;
  return st.tracker.recordTurn({
    usage: signals.usage,
    compactedSinceLastTurn: compacted,
    turnGapMs,
    providerKey: signals.providerKey,
    ...(sentPrefix !== undefined ? { sentPrefix } : {}),
  });
}
