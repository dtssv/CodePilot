// Compaction event-diff utilities: which events a compaction genuinely
// synthesised (and must be appended) versus what is already persisted, and
// where the retained tail begins in the append-only log.

import { linkIdForEvent } from "./eventMeta.js";
import type { Event } from "@codepilot/contracts/events.js";

/** Link ids of every event already in the append-only log. */
function persistedLinkIdSet(persisted: readonly Event[]): Set<string> {
  const ids = new Set<string>();
  for (const p of persisted) {
    const id = linkIdForEvent(p);
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * The subset of a compaction result that is genuinely new and must be
 * appended to the log: the synthesised `compaction` summary (new by
 * construction) plus any `plan`/pins/tail events whose stable link id is not
 * already persisted. Everything already on disk — the retained tail, folded
 * copies (same link id as their original), carried-forward pins — is skipped,
 * so the append-only log is never duplicated.
 */
export function newCompactionEvents(persisted: readonly Event[], events: readonly Event[]): Event[] {
  const persistedLinkIds = persistedLinkIdSet(persisted);
  const out: Event[] = [];
  for (const e of events) {
    // The fresh compaction summary heads the result and is always new; keep it
    // even if its (keepFrom-less) link id coincidentally collides.
    if (e.type === "compaction") {
      out.push(e);
      continue;
    }
    const id = linkIdForEvent(e);
    if (id && persistedLinkIds.has(id)) continue;
    if (persisted.includes(e)) continue;
    out.push(e);
  }
  return out;
}

/**
 * The compaction `keepFrom` boundary: the position in `persisted` of the
 * first retained tail event — i.e. the first event in `events` (after the new
 * prefix) that is already persisted. Matched by link id so a folded/stamped
 * copy still resolves to its on-disk original. Returns `persisted.length`
 * (empty tail) when no retained event is found.
 */
export function compactionKeepFrom(persisted: readonly Event[], events: readonly Event[]): number {
  const persistedLinkIds = persistedLinkIdSet(persisted);
  for (const e of events) {
    if (e.type === "compaction") continue;
    const byRef = persisted.indexOf(e);
    if (byRef >= 0) return byRef;
    const id = linkIdForEvent(e);
    if (id && persistedLinkIds.has(id)) {
      const idx = persisted.findIndex((p) => linkIdForEvent(p) === id);
      if (idx >= 0) return idx;
    }
  }
  return persisted.length;
}
