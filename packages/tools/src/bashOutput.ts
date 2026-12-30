// bash_output: poll a background job started with bash(run_in_background).

import { spillHeadTail } from "@codepilot/kernel/spill.js";
import { z } from "zod";
import type { ToolContext, ToolDef } from "@codepilot/kernel/types.js";
import { getJob, describeUnknownJob, assertJobOwner, suppressJobCompletionSteer } from "./bashJobs.js";
import { readJobLog, consumeJobLog } from "./bashJobLogs.js";

/** Keep background poll results bounded too: long chunks spill to an artifact
 * with a tail-weighted inline view so the end of a build log stays visible. */
const OUTPUT_SPILL_THRESHOLD = 4_000;
const OUTPUT_INLINE_HEAD = 400;
const OUTPUT_INLINE_TAIL = 2_800;

function boundOutput(ctx: ToolContext, text: string, hint: string) {
  return spillHeadTail(ctx, text, hint, {
    threshold: OUTPUT_SPILL_THRESHOLD,
    head: OUTPUT_INLINE_HEAD,
    tail: OUTPUT_INLINE_TAIL,
  });
}

const schema = z.object({
  job_id: z.string().describe('Job id from bash (e.g. "job_1a2b3c4d").'),
  offset: z.number().int().nonnegative().optional().describe("Byte offset; omit to resume last cursor; ignored with tail."),
  tail: z.number().int().positive().max(2000).optional().describe("Last N lines of full log (diagnostic); does not advance cursor."),
});

const outputSchema = z.object({
  jobId: z.string(),
  status: z.string(),
  exitCode: z.number().nullable().optional(),
  output: z.string(),
  nextOffset: z.number().optional(),
  totalBytes: z.number().optional(),
});

export const bashOutputTool: ToolDef<typeof schema> = {
  name: "bash_output",
  exposure: "deferred",
  description:
    "Poll a background bash job (`job_id`): status + new output since the previous poll, with `next_offset`. " +
    "Pass `tail` for a diagnostic tail (does not advance cursor). Large chunks spill to an artifact with a bounded tail view. " +
    "Don't tight-loop; do other work between polls.",
  inputSchema: schema,
  outputSchema,
  permission: "read",
  permissionDomain: { kind: "content" },
  // Incremental polling advances the shared per-job consumption cursor — a
  // mutation; concurrent polls of one job would skip or duplicate output.
  mayOverlap: () => false,
  hasSideEffects: () => true,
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
    const m = job.meta;
    // Terminal status already in this tool_result — suppress duplicate steer.
    if (m.status !== "running") {
      suppressJobCompletionSteer(ctx.cwd, input.job_id);
      if (job.logFlushed) await job.logFlushed;
    }
    const statusLine =
      `job ${m.id}: ${m.status}` +
      (m.exitCode !== undefined && m.exitCode !== null ? ` (exit ${m.exitCode})` : "") +
      ` — started ${m.startedAt}` +
      (m.sandboxed ? ` [sandboxed: ${m.sandboxBackend}]` : "");

    if (input.tail !== undefined) {
      const log = await readJobLog(ctx.cwd, input.job_id, input.tail);
      const bounded = await boundOutput(ctx, log, `bash_output:${m.id}:tail`);
      return {
        content: `${statusLine}\n${bounded.content}`,
        artifactRef: bounded.artifactRef,
        structuredContent: {
          jobId: m.id,
          status: m.status,
          exitCode: m.exitCode ?? null,
          output: bounded.content,
        },
      };
    }

    const slice = await consumeJobLog(ctx.cwd, input.job_id, input.offset);
    const bounded = await boundOutput(ctx, slice.text, `bash_output:${m.id}`);
    const cursorLine = `offset ${slice.fromOffset} → next_offset ${slice.nextOffset} / ${slice.totalBytes} bytes`;
    return {
      content: `${statusLine}\n${cursorLine}\n${bounded.content}`,
      artifactRef: bounded.artifactRef,
      structuredContent: {
        jobId: m.id,
        status: m.status,
        exitCode: m.exitCode ?? null,
        output: bounded.content,
        nextOffset: slice.nextOffset,
        totalBytes: slice.totalBytes,
      },
    };
  },
};
