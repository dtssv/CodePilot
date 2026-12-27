/** Shared sub-agent run-list projection. Hosts own the run's inner view shape. */

import type { Event } from "@codepilot/contracts";

export interface SubagentRunSkeleton {
  index: number;
  objective: string;
  state: "running" | "ok" | "failed" | "interrupted";
  runSeq?: number | undefined;
  sessionId?: string | undefined;
  background?: boolean | undefined;
}

export interface SubagentRunProjectionAdapter<Run extends SubagentRunSkeleton> {
  /** Create host-specific storage for a newly observed run. Common metadata is
   * overlaid by the shared projection, so this only needs host view fields. */
  createRun(event: Extract<Event, { type: "subagent" }>): Run;
  /** Apply host-specific metadata side effects (for example finish timestamps). */
  mergeRunMetadata?(run: Run, event: Extract<Event, { type: "subagent" }>): Run;
  /** Fold one nested event into the host-specific inner view. */
  projectInnerEvent(run: Run, event: Event): Run;
}

/** Upsert a sub-agent run by fan-out index, keep deterministic ordering, merge
 * lifecycle metadata once, and route at most one nested event into the host
 * view. This is the composition-level counterpart of the flat-row projection. */
export function upsertSubagentRun<Run extends SubagentRunSkeleton>(
  currentRuns: readonly Run[],
  event: Extract<Event, { type: "subagent" }>,
  adapter: SubagentRunProjectionAdapter<Run>,
): Run[] {
  const runs = [...currentRuns];
  let index = runs.findIndex((run) => run.index === event.index);
  if (index < 0) {
    runs.push(adapter.createRun(event));
    runs.sort((a, b) => a.index - b.index);
    index = runs.findIndex((run) => run.index === event.index);
  }
  const current = runs[index];
  if (!current) return runs;
  let next: Run = {
    ...current,
    runSeq: event.runSeq ?? current.runSeq,
    sessionId: event.sessionId ?? current.sessionId,
    background: event.background ?? current.background,
    state: event.state ?? current.state,
  };
  next = adapter.mergeRunMetadata?.(next, event) ?? next;
  if (event.event) next = adapter.projectInnerEvent(next, event.event);
  runs[index] = next;
  return runs;
}
