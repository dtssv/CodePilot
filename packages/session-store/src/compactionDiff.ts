// Compaction event-diff utilities: which events a compaction genuinely
// synthesised (and must be appended) versus what is already persisted, and
// where the retained tail begins in the append-only log.

import { linkIdForEvent } from "./eventMeta.js";
import type { Event } from "@codepilot/contracts/events.js";

const EVENT_META_FIELDS = new Set(["nodeId", "parentId", "treeParent", "cwd", "gitBranch", "version", "schemaVersion", "ts"]);

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const next = (value as Record<string, unknown>)[key];
      if (next !== undefined) out[key] = stableValue(next);
    }
    return out;
  }
  return value;
}

/** Identity of an event's payload, independent of append-time metadata. Used
 * to recognize retained tail events that have no stable link id (status,
 * usage, plan, notices, invocations, …) after compaction copied them. */
function eventContentKey(e: Event): string {
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(e as unknown as Record<string, unknown>)) {
    if (EVENT_META_FIELDS.has(key)) continue;
    if (value !== undefined) payload[key] = value;
  }
  return JSON.stringify(stableValue(payload));
}

/** Link ids of every event already in the append-only log. */
function persistedLinkIdSet(persisted: readonly Event[]): Set<string> {
  const ids = new Set<string>();
  for (const p of persisted) {
    const id = linkIdForEvent(p);
    if (id) ids.add(id);
  }
  return ids;
}

function compactionAlreadyPersisted(persisted: readonly Event[], event: Extract<Event, { type: "compaction" }>): boolean {
  const eventKey = event.keepFrom === undefined ? eventContentKey(event) : undefined;
  return persisted.some((p) => {
    if (p.type !== "compaction") return false;
    if (event.keepFrom !== undefined && p.keepFrom === event.keepFrom) return true;
    if (event.ts !== undefined && p.ts === event.ts) return true;
    if (event.nodeId !== undefined && p.nodeId === event.nodeId) return true;
    if (event.keepFrom === undefined) return eventKey !== undefined && eventContentKey(p) === eventKey;
    return p.summary === event.summary && p.generation === event.generation && p.kind === event.kind;
  });
}

/**
 * The subset of a compaction result that is genuinely new and must be
 * appended to the log: the synthesised `compaction` summary (new by
 * construction) plus any `plan`/pins/tail events whose stable link id or
 * metadata-free payload is not already persisted. Everything already on disk
 * — the retained tail, folded copies, carried-forward pins, and a reused
 * compaction boundary — is skipped, so the append-only log is never
 * duplicated.
 */
export function newCompactionEvents(persisted: readonly Event[], events: readonly Event[]): Event[] {
  const persistedLinkIds = persistedLinkIdSet(persisted);
  const persistedContentKeys = new Set<string>();
  for (const p of persisted) {
    if (linkIdForEvent(p) === undefined) persistedContentKeys.add(eventContentKey(p));
  }
  // Everything before the retained tail is a freshly synthesised prefix
  // (boundary, merged ledger, pinned messages, rescued plan). The tail starts
  // at the first unpinned message; only tail copies are matched by payload so
  // a genuinely new rescued plan cannot collide with an older identical plan.
  let tailStart = events.length;
  for (let i = 1; i < events.length; i++) {
    const candidate = events[i]!;
    if (candidate.type === "message" && (candidate as { pinned?: boolean | undefined }).pinned !== true) {
      tailStart = i;
      break;
    }
  }
  const out: Event[] = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.type === "compaction") {
      if (compactionAlreadyPersisted(persisted, e)) continue;
      out.push(e);
      continue;
    }
    const id = linkIdForEvent(e);
    if (id) {
      if (persistedLinkIds.has(id)) continue;
    } else if (i >= tailStart && persistedContentKeys.has(eventContentKey(e))) {
      continue;
    }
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
