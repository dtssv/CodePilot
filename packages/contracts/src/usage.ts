// Token/cost usage rows and their delegated-execution identity. Kept
// separate from the event union so the wire event catalog stays focused on
// transcript/control event shapes.

import type { UsageInfo } from "./blocks.js";

/** Execution identity for usage rolled into a parent session. The ids mirror
 * the corresponding `subagent` progress wrapper so replay, live UI and cost
 * reports correlate the same child run without inferring causality from row
 * order. */
export interface UsageAttribution {
  kind: "subagent";
  parentToolCallId?: string | undefined;
  subagentSessionId?: string | undefined;
  agentType?: string | undefined;
  model?: string | undefined;
  teamRole?: string | undefined;
  teamMember?: string | undefined;
}

/** Provider token/cost consumption. Rollup rows are terminal child totals
 * copied onto the parent ledger; direct rows are one serving model's usage. */
export interface UsageEvent {
  type: "usage";
  usage: UsageInfo;
  /** True when this event rolls sub-agent tokens into the parent after
   * the child finished. Must not update last-provider-input heuristics
   * used for auto-compaction (it is a sum, not a single request size). */
  rollup?: boolean | undefined;
  /** Model whose usage this row measures. Direct rows use the serving
   * model; rollup rows use the child's effective model when known. */
  model?: string | undefined;
  /** Delegated execution that consumed these tokens. Absent on direct
   * parent-model usage. */
  attribution?: UsageAttribution | undefined;
}
