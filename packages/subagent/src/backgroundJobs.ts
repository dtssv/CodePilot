// Durable projection and reconciliation for background sub-agent jobs. The
// parent session JSONL is authoritative; the in-memory registry only covers
// jobs still owned by this process.

import type { Event } from "@codepilot/contracts/events.js";
import type { BackgroundSubagentMeta } from "./subagentJobs.js";

type BackgroundSubagentJobStatus = "running" | "ok" | "failed" | "interrupted";

/** User-facing durable state of one background sub-agent dispatch. */
export interface BackgroundSubagentJob {
  sessionId: string;
  parentToolCallId: string;
  index: number;
  objective: string;
  runSeq?: number | undefined;
  status: BackgroundSubagentJobStatus;
  startedAt?: number | undefined;
  updatedAt?: number | undefined;
  finishedAt?: number | undefined;
  summary?: string | undefined;
  steps?: number | undefined;
  /** True when this process still owns the abort controller/promise. */
  live: boolean;
  /** True when reload reconciliation proved a persisted running job was dead. */
  reconciled?: boolean | undefined;
}

function terminal(status: string | undefined): boolean {
  return status === "ok" || status === "failed" || status === "interrupted";
}

/** Fold persisted `subagent` wrapper rows into one job per stable session id. */
export function projectBackgroundSubagentJobs(events: readonly Event[]): BackgroundSubagentJob[] {
  const jobs = new Map<string, BackgroundSubagentJob>();
  for (const e of events) {
    if (e.type === "system_notice" && e.kind === "background_subagent_completion" && e.subagentSessionId) {
      const prior = jobs.get(e.subagentSessionId);
      if (prior && e.subagentStatus) {
        // A completion notice for an older run must never overwrite a newer
        // run's state for the same session id. Compatibility keeps legacy
        // rows without a sequence usable on either side.
        if (e.subagentRunSeq !== undefined && prior.runSeq !== undefined && e.subagentRunSeq !== prior.runSeq) {
          continue;
        }
        // Completion delivery is independently durable. Use it only as terminal
        // evidence for a job already projected from lifecycle rows; never parse
        // the notice text to reconstruct objective/input.
        prior.status = e.subagentStatus;
        if (e.subagentRunSeq !== undefined) prior.runSeq = e.subagentRunSeq;
        const at = typeof e.ts === "number" ? e.ts : undefined;
        if (at !== undefined) {
          prior.updatedAt = prior.updatedAt === undefined ? at : Math.max(prior.updatedAt, at);
          if (terminal(e.subagentStatus)) prior.finishedAt = at;
        }
      }
      continue;
    }
    if (e.type !== "subagent" || e.background !== true || !e.sessionId) continue;
    const at = typeof e.ts === "number" ? e.ts : undefined;
    const existing = jobs.get(e.sessionId);
    const job: BackgroundSubagentJob = existing ?? {
      sessionId: e.sessionId,
      parentToolCallId: e.parentToolCallId,
      index: e.index,
      objective: e.objective,
      ...(e.runSeq !== undefined ? { runSeq: e.runSeq } : {}),
      status: "running",
      live: false,
    };
    job.parentToolCallId = e.parentToolCallId;
    job.index = e.index;
    if (e.objective) job.objective = e.objective;
    if (e.runSeq !== undefined) job.runSeq = e.runSeq;
    if (at !== undefined) {
      job.startedAt = job.startedAt === undefined ? at : Math.min(job.startedAt, at);
      job.updatedAt = job.updatedAt === undefined ? at : Math.max(job.updatedAt, at);
    }
    if (e.state) {
      job.status = e.state;
      if (terminal(e.state)) job.finishedAt = at ?? Date.now();
    }
    if (e.summary !== undefined) job.summary = e.summary;
    if (e.steps !== undefined) job.steps = e.steps;
    jobs.set(e.sessionId, job);
  }
  return [...jobs.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

/** Merge the process-local registry over the durable projection. */
export function mergeLiveBackgroundSubagentJobs(projected: readonly BackgroundSubagentJob[], live: readonly BackgroundSubagentMeta[]): BackgroundSubagentJob[] {
  const out = new Map<string, BackgroundSubagentJob>();
  for (const job of projected) out.set(job.sessionId, { ...job });
  for (const meta of live) {
    const prior = out.get(meta.sessionId);
    out.set(meta.sessionId, {
      sessionId: meta.sessionId,
      parentToolCallId: prior?.parentToolCallId ?? "",
      index: prior?.index ?? 0,
      objective: meta.objective || prior?.objective || "",
      ...(meta.runSeq !== undefined ? { runSeq: meta.runSeq } : prior?.runSeq !== undefined ? { runSeq: prior.runSeq } : {}),
      status: meta.status,
      startedAt: meta.startedAt,
      updatedAt: meta.finishedAt ?? prior?.updatedAt ?? meta.startedAt,
      ...(meta.finishedAt !== undefined ? { finishedAt: meta.finishedAt } : {}),
      ...(meta.summary !== undefined ? { summary: meta.summary } : prior?.summary !== undefined ? { summary: prior.summary } : {}),
      ...(meta.steps !== undefined ? { steps: meta.steps } : prior?.steps !== undefined ? { steps: prior.steps } : {}),
      live: meta.status === "running",
    });
  }
  return [...out.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

/** Persisted jobs still marked running but not owned by this process. A writer
 * session holds the session lease, so such rows can only belong to a dead or
 * disposed process and must be reconciled as interrupted. */
export function staleRunningBackgroundSubagentJobs(events: readonly Event[], live: readonly BackgroundSubagentMeta[]): BackgroundSubagentJob[] {
  const liveIds = new Set(live.filter((m) => m.status === "running").map((m) => m.sessionId));
  return projectBackgroundSubagentJobs(events).filter((job) => job.status === "running" && !liveIds.has(job.sessionId));
}
