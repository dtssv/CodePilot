// Output-budget attribution: turns the durable `content_replacement` offload
// records into a per-tool / per-target report. Pure projection over the event
// stream — the same records audit and GC already consume — so the report is
// reproducible from any replay of the log and costs nothing at runtime.
//
// The question it answers: which tools are producing outputs large enough to
// spill, how much context did spilling save, and where are the full payloads
// to inspect. Without it the budget mechanism is invisible until compaction.

import type { Event } from "@codepilot/contracts/events.js";

interface BudgetOffload {
  /** Originating tool name (absent for image offloads). */
  tool?: string | undefined;
  target: "tool_result" | "image" | "tool_call_input";
  /** Pre-offload payload size in bytes. */
  bytes: number;
  artifactRef: string;
}

interface BudgetToolShare {
  tool: string;
  count: number;
  bytes: number;
}

export interface BudgetReport {
  offloadCount: number;
  /** Total bytes moved out of the inline context across all offloads. */
  totalBytes: number;
  /** Per-tool aggregation, sorted descending by bytes. */
  byTool: BudgetToolShare[];
  /** Per-target aggregation. */
  byTarget: {
    tool_result: { count: number; bytes: number };
    tool_call_input: { count: number; bytes: number };
    image: { count: number; bytes: number };
  };
  /** Largest individual offloads (up to 5), for direct read_artifact inspection. */
  largest: BudgetOffload[];
}

/** Compose the budget report from a session's event stream. Events without
 * offload records contribute nothing; ordering of `largest` is by bytes
 * descending with stable first-seen tiebreak. */
export function analyzeBudgetUsage(events: readonly Event[]): BudgetReport {
  const offloads: BudgetOffload[] = [];
  for (const e of events) {
    if (e.type !== "content_replacement") continue;
    offloads.push({
      ...(e.tool !== undefined ? { tool: e.tool } : {}),
      target: e.target,
      bytes: e.bytes,
      artifactRef: e.artifactRef,
    });
  }

  const byToolMap = new Map<string, { count: number; bytes: number }>();
  const byTarget: BudgetReport["byTarget"] = {
    tool_result: { count: 0, bytes: 0 },
    tool_call_input: { count: 0, bytes: 0 },
    image: { count: 0, bytes: 0 },
  };
  let totalBytes = 0;
  for (const o of offloads) {
    totalBytes += o.bytes;
    const tgt = byTarget[o.target];
    tgt.count++;
    tgt.bytes += o.bytes;
    if (o.tool) {
      const cur = byToolMap.get(o.tool) ?? { count: 0, bytes: 0 };
      cur.count++;
      cur.bytes += o.bytes;
      byToolMap.set(o.tool, cur);
    }
  }

  const byTool = [...byToolMap.entries()].map(([tool, agg]) => ({ tool, count: agg.count, bytes: agg.bytes })).sort((a, b) => b.bytes - a.bytes);

  const largest = offloads
    .map((o, i) => ({ o, i }))
    .sort((a, b) => b.o.bytes - a.o.bytes || a.i - b.i)
    .slice(0, 5)
    .map(({ o }) => o);

  return {
    offloadCount: offloads.length,
    totalBytes,
    byTool,
    byTarget,
    largest,
  };
}
