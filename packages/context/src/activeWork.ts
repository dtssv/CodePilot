// Model-visible rendering of the active side-effect manifest carried by a
// compaction boundary. Kept in the context package so token estimation and
// provider projection use exactly the same text.

import type { CompactionActiveWork } from "@codepilot/contracts/events.js";

export const ACTIVE_WORK_ITEM_CAP = 20;
export const ACTIVE_WORK_TEXT_CHARS = 200;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function capped(text: string): string {
  const clean = oneLine(text);
  return clean.length <= ACTIVE_WORK_TEXT_CHARS
    ? clean
    : `${clean.slice(0, ACTIVE_WORK_TEXT_CHARS - 1)}…`;
}

/** Render the checkpoint manifest as deterministic provider-visible context.
 * Returns an empty string when nothing was active. */
export function formatCompactionActiveWork(activeWork: CompactionActiveWork | undefined): string {
  if (!activeWork) return "";
  const lines: string[] = [];
  for (const job of (activeWork.backgroundJobs ?? []).slice(0, ACTIVE_WORK_ITEM_CAP)) {
    const owner = job.ownerSessionId ? ` (owner ${job.ownerSessionId})` : "";
    lines.push(`- background job ${job.id}${owner}: ${capped(job.command)}`);
  }
  for (const subagent of (activeWork.subagents ?? []).slice(0, ACTIVE_WORK_ITEM_CAP)) {
    const run = subagent.runSeq !== undefined ? ` run ${subagent.runSeq}` : "";
    lines.push(`- subagent ${subagent.sessionId}${run}: ${capped(subagent.objective)}`);
  }
  if (lines.length === 0) return "";
  return [
    "Active side-effect owners still running at this checkpoint (do not restart them; their completion will be reported separately):",
    ...lines,
  ].join("\n");
}
