// bash_kill: stop a running background job (SIGTERM).

import { z } from "zod";
import type { ToolDef } from "@codepilot/kernel/types.js";
import { killJob, getJob, describeUnknownJob, assertJobOwner, suppressJobCompletionSteer } from "./bashJobs.js";
import { readJobLog } from "./bashJobLogs.js";

const schema = z.object({
  job_id: z.string().describe('Job id returned by bash (e.g. "job_1a2b3c4d").'),
});

/** Tail lines attached when killing a job that already reached a terminal state. */
const TERMINAL_TAIL_LINES = 40;

export const bashKillTool: ToolDef<typeof schema> = {
  name: "bash_kill",
  exposure: "deferred",
  description: "SIGTERM a background `bash` job by `job_id`. Kill unused background jobs before finishing.",
  inputSchema: schema,
  outputSchema: z
    .object({
      jobId: z.string(),
      killed: z.boolean(),
      alreadyTerminal: z.boolean().optional(),
    })
    .strict(),
  permission: "execute",
  permissionDomain: { kind: "content" },
  replay: "never",
  // A SIGTERM control round-trip is local and fast; the bound only guards a
  // stuck job-registry read.
  timeoutMs: 15_000,
  interrupt: { behavior: "block" },
  async execute(input, ctx) {
    const job = await getJob(ctx.cwd, input.job_id);
    if (!job) {
      return {
        content: describeUnknownJob(ctx.cwd, input.job_id),
        isError: true,
      };
    }
    const ownerErr = assertJobOwner(job, ctx.sessionId);
    if (ownerErr) return { content: ownerErr, isError: true };
    const ok = await killJob(ctx.cwd, input.job_id);
    if (ok) {
      return {
        content: `sent SIGTERM to ${input.job_id}`,
        structuredContent: { jobId: input.job_id, killed: true },
      };
    }
    // Stopping an already-finished job is an idempotent no-op rather than an
    // error; include the exit code and log tail so the caller does not need an
    // extra bash_output turn to inspect what happened. It also counts as the
    // model observing the terminal state, so later recovery must not duplicate
    // the completion steer.
    suppressJobCompletionSteer(ctx.cwd, input.job_id);
    const exitInfo = job.meta.exitCode !== undefined && job.meta.exitCode !== null ? ` (exit code ${job.meta.exitCode})` : "";
    if (job.logFlushed) await job.logFlushed;
    const tail = await readJobLog(ctx.cwd, input.job_id, TERMINAL_TAIL_LINES).catch(() => "");
    const header = `job ${input.job_id} is already ${job.meta.status}${exitInfo} — nothing to kill`;
    return {
      structuredContent: {
        jobId: input.job_id,
        killed: false,
        alreadyTerminal: true,
      },
      content: tail.trim() ? `${header}\n\n${tail}` : header,
    };
  },
};
