// Cost-gated prompt-cache warming after a turn.

import { cacheTtlMs, decideCacheWarm } from "@codepilot/context/cacheWarmer.js";
import type { CompactionEconomyHost } from "./types.js";

export function cancelCacheWarm(host: CompactionEconomyHost): void {
  if (host.usageState.warmTimer()) {
    clearTimeout(host.usageState.warmTimer()!);
    host.usageState.setWarmTimer(null);
  }
  if (host.usageState.warmAbort()) {
    host.usageState.warmAbort()?.abort();
    host.usageState.setWarmAbort(null);
  }
}

/**
 * Schedule a cost-gated prompt-cache warm for the turn's exact request. The
 * agent hands us the prefix size + a faithful 1-token replay closure; we
 * decide via `decideCacheWarm` whether the expected savings beat the warm's
 * own cost, and if so fire the replay at ~90% of the cache TTL. Fire-and-
 * forget and fully fail-soft.
 */
export function scheduleCacheWarm(
  host: CompactionEconomyHost,
  candidate: {
    prefixTokens: number;
    replay: (signal: AbortSignal) => Promise<void>;
  },
): void {
  // A new candidate supersedes any pending one.
  cancelCacheWarm(host);
  if (host.config.cacheWarming !== true) return; // opt-in
  const decision = decideCacheWarm({
    model: host.model,
    ttlMs: cacheTtlMs(host.model, host.config.promptCache?.ttl),
    prefixTokens: candidate.prefixTokens,
    continuationProbability: host.usageState.continuationProb(),
    // A budget-derived thinking block changes with max_tokens; capping output
    // at 1 would write a different cache entry, so refuse to warm then.
    replayWouldDiffer: (host.config.thinkingBudget ?? 0) > 0 || host.config.reasoningEffort !== undefined,
  });
  if (!decision.warm) return;
  const abort = new AbortController();
  host.usageState.setWarmAbort(abort);
  host.usageState.setWarmTimer(
    setTimeout(() => {
      host.usageState.setWarmTimer(null);
      if (abort.signal.aborted || host.disposed) return;
      void candidate.replay(abort.signal).catch(() => undefined);
    }, decision.delayMs),
  );
  // Don't keep the process alive just to warm a cache.
  host.usageState.warmTimer()?.unref?.();
}

/** List (paths only) the last N files the dropped turns touched. Bodies are
 * not re-embedded — the model re-reads the history archive on demand. */
