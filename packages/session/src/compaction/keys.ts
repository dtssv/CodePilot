// History fingerprints and keys used to validate cached compaction results.

import type { Event } from "@codepilot/contracts/events.js";
import type { CompactionEconomyHost } from "./types.js";

/** Cheap content fingerprint of the live transcript. Pre-compaction results
 * are keyed by this so a cached summary is only reused when the exact
 * history it summarised is still current — a changed fingerprint discards
 * the cache and falls back to synchronous compaction. */
export function historyFingerprint(host: CompactionEconomyHost): string {
  return `${host.events.length}:${host.lastPersistedLinkId ?? ""}`;
}

/** Stability hash over the type+identity sequence of the given events.
 * Pruning truncates bodies but never reorders, removes, or re-ids events, so
 * the hash survives it; any mid-history compaction rewrites the sequence and
 * voids it. Not a content hash — purely "is this the same event sequence". */
export function eventSequenceHash(events: readonly Event[]): string {
  let h = 0;
  for (const e of events) {
    const rec = e as unknown as Record<string, unknown>;
    const s = `${e.type}:${typeof rec.id === "string" ? rec.id : ""}:${typeof rec.nodeId === "string" ? rec.nodeId : ""}|`;
    for (let i = 0; i < s.length; i++) {
      h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
    }
  }
  return String(h);
}

/** Everything a pre-compaction result depends on besides the history itself.
 * Instructions shape the summary text; the small model IS the summariser; the
 * shrink rung sizes the target. A cache keyed by history alone would reuse a
 * summary computed under stale instructions or the wrong escalation depth. */
export function precomputeKey(host: CompactionEconomyHost, extraInstructions: string | undefined): string {
  return [historyFingerprint(host), extraInstructions ?? "", host.config.smallModel ?? host.model, String(host.compactionState.failStreak())].join("|");
}
