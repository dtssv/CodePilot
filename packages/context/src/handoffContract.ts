// The typed contract for what a compaction re-injects into the live context,
// in canonical order. Both assembly paths — the model-summary pass in
// compactRun and the deterministic hard trim in hardTrim — build their
// replacement prefix through `assembleCompactionPrefix`, so the model always
// sees the same handoff shape regardless of which pass produced it.
//
// Section order (fixed, with provenance):
//   1. boundary      — the compaction event itself: small-model handoff, or
//                      the deterministic trim stub when no summary applied.
//                      Orientation first: everything after it is evidence.
//   2. file-ledger   — deterministic extraction from dropped tool calls:
//                      which files were read / modified. State, not prose.
//   3. pinned        — user-pinned messages carried verbatim. A pin is a user
//                      mandate and survives EVERY compaction form intact.
//   4. plan          — the most recent plan state, rescued only when the
//                      retained tail does not already carry one (dedup rule:
//                      a newer plan in the tail supersedes the rescued one).
//   5. recent-tail   — the verbatim retained tail, appended by the caller.
//
// Files also re-enter through the boundary summary itself (restored-files
// list + archive pointer, session-side, budgeted by `compactRestoreFiles`);
// rules/memory/skills re-enter through the volatile system-prompt rebuild.
// Neither is an event section, but both are part of the contract's ordering:
// system sections first (they frame the turn), then this event prefix.

import type { PlanStep } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";

type HandoffSection = "boundary" | "file-ledger" | "pinned" | "plan" | "recent-tail";

export const HANDOFF_SECTION_ORDER: readonly HandoffSection[] = ["boundary", "file-ledger", "pinned", "plan", "recent-tail"];

interface CompactionPrefixParts {
  /** The compaction boundary event (summary handoff or trim stub). */
  boundary: Extract<Event, { type: "compaction" }>;
  /** Merged file ledger for the dropped range, when any file was touched. */
  ledger?: Extract<Event, { type: "file_ledger" }> | null | undefined;
  /** Pinned messages from the dropped range, carried verbatim. */
  pins?: Event[] | undefined;
  /** Most recent plan from the dropped range. */
  plan?: PlanStep[] | undefined;
  /** True when the retained tail already carries a plan — the dedup rule. */
  recentHasPlan: boolean;
}

/** Ordered dedup-applied replacement prefix: boundary, ledger, pins, plan.
 * The caller appends the retained tail itself. */
export function assembleCompactionPrefix(parts: CompactionPrefixParts): Event[] {
  const out: Event[] = [parts.boundary];
  if (parts.ledger) out.push(parts.ledger);
  for (const pin of parts.pins ?? []) out.push(pin);
  if (parts.plan && !parts.recentHasPlan) {
    out.push({ type: "plan", steps: parts.plan } as Event);
  }
  return out;
}

/** Pinned messages in a dropped range — the user-mandated survivors. */
export function carriedPins(drop: readonly Event[]): Event[] {
  return drop.filter((e) => e.type === "message" && (e as { pinned?: boolean | undefined }).pinned === true);
}
