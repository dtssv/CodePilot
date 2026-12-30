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

/** Bookkeeping work that called an auxiliary model outside the main turn
 * stream. */
export type UsageAuxiliaryPurpose = "compaction" | "title" | "branch-summary";

/** Provider token/cost consumption. Rollup rows are terminal child totals
 * copied onto the parent ledger; direct rows are one serving model's usage. */
/** Add two usage observations lane-wise, preserving undefined optionals. */
export function mergeUsageInfo(a: UsageInfo, b: UsageInfo): UsageInfo {
  const sum = (x: number | undefined, y: number | undefined): number | undefined =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const total: UsageInfo = {
    input: (a.input ?? 0) + (b.input ?? 0),
    output: (a.output ?? 0) + (b.output ?? 0),
  };
  const cacheRead = sum(a.cacheRead, b.cacheRead);
  if (cacheRead !== undefined) total.cacheRead = cacheRead;
  const cacheWrite = sum(a.cacheWrite, b.cacheWrite);
  if (cacheWrite !== undefined) total.cacheWrite = cacheWrite;
  const costUSD = sum(a.costUSD, b.costUSD);
  if (costUSD !== undefined) total.costUSD = costUSD;
  const cacheBreakpoints = sum(a.cacheBreakpoints, b.cacheBreakpoints);
  if (cacheBreakpoints !== undefined) total.cacheBreakpoints = cacheBreakpoints;
  return total;
}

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
  /** Marks a bookkeeping model call (compaction/title/branch summary). Such a
   * row is billed in session totals but is not a transcript-sized request and
   * must not anchor context-window measurements. */
  auxiliary?: UsageAuxiliaryPurpose | undefined;
}

/** Build the durable row for one bookkeeping model call. */
export function auxiliaryUsageEvent(purpose: UsageAuxiliaryPurpose, usage: UsageInfo, model?: string): UsageEvent {
  return {
    type: "usage",
    usage,
    auxiliary: purpose,
    ...(model ? { model } : {}),
  };
}
