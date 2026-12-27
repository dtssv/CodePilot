// Resume overlay for persisted micro-fold events. The writer does not emit
// these; the overlay rebuilds the same model-facing bodies for transcripts
// that already recorded stubs.

import type { Event } from "@codepilot/contracts/events.js";

/** Latest stub per toolCallId from durable micro-fold events in `events`. */
export function collectPruneOverlays(events: readonly Event[]): Map<string, string> {
  const stubs = new Map<string, string>();
  for (const e of events) {
    if (e.type !== "compaction" || e.kind !== "micro-fold") continue;
    const folds = e.folds;
    if (!folds || folds.length === 0) continue;
    for (const f of folds) {
      if (f.toolCallId && f.content) stubs.set(f.toolCallId, f.content);
    }
  }
  return stubs;
}

/**
 * Overlay durable prune stubs onto tool_result bodies. Original events in the
 * JSONL are unchanged; this only shapes the model-facing copy.
 */
export function applyToolResultPruneOverlays(events: readonly Event[]): Event[] {
  const stubs = collectPruneOverlays(events);
  if (stubs.size === 0) return events as Event[];
  let changed = false;
  const out = events.map((e) => {
    if (e.type !== "tool_result") return e;
    const stub = stubs.get(e.toolCallId);
    if (!stub || e.content === stub) return e;
    changed = true;
    return { ...e, content: stub };
  });
  return changed ? out : (events as Event[]);
}
