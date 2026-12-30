// Job-completion notice wiring + durable-outbox recovery: listener
// registration for shell/media job completion, recovery emission for jobs
// that finished while their owning session object was closed, and the
// completion-wake queue for notices recorded but never delivered. Extracted
// from session-lifecycle.ts — the size ratchet ceiling's exit condition
// ("recovery concepts move to own modules"). Behavior unchanged.
// @module session/sessionJobCompletions

import { onJobCompletion, isJobCompletionSteerSuppressed, recoverableJobCompletions, type JobMeta } from "@codepilot/tools/bashJobs.js";
import { readJobLog } from "@codepilot/tools/bashJobLogs.js";
import { onImageJobCompletion, recoverableImageJobCompletions, type ImageJobMeta } from "@codepilot/tools/imageJobs.js";
import { pendingSystemNotices } from "./systemNotices.js";
import { visibleHistory } from "@codepilot/context/compaction.js";
import type { Event } from "@codepilot/contracts/events.js";

interface JobCompletionHost {
  cwd: string;
  id: string;
  jobListeners: readonly (() => void)[];
  addJobListener(listener: () => void): void;
  persisted: readonly Event[];
  backgroundSubagents?: { list(): Array<{ sessionId: string }> } | undefined;
  emitSystemNotice(notice: { id: string; kind: string; text: string }): void;
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "queueSystemCompletionWake">;
}

/** Session ids whose background jobs this session is allowed to surface.
 * Sub-agents stamp their own id on the jobs they start, and they are not
 * session objects with their own completion listeners, so the parent owns
 * those notices. */
function jobOwnerIds(host: JobCompletionHost): string[] {
  const ids = new Set<string>([host.id]);
  for (const meta of host.backgroundSubagents?.list() ?? []) ids.add(meta.sessionId);
  for (const event of host.persisted) {
    if (event.type === "subagent" && event.sessionId) ids.add(event.sessionId);
  }
  return [...ids];
}

function sessionOwnsJob(host: JobCompletionHost, ownerSessionId: string | undefined): boolean {
  return ownerSessionId !== undefined && jobOwnerIds(host).includes(ownerSessionId);
}

/** Wire completion listeners and emit recovery notices for shell + media
 * jobs. Called once during session init after the lease is held. */
export async function wireJobCompletionNoticeRecovery(host: JobCompletionHost): Promise<void> {
  const emitBashJobCompletion = (meta: JobMeta): void => {
    // Completion listeners are registered per cwd, so every open session in
    // the workspace hears the same terminal job. Deliver only to the owner.
    if (!sessionOwnsJob(host, meta.ownerSessionId)) return;
    // Skip when bash_output already returned terminal status, or bash_kill
    // initiated the stop — otherwise the same tail is steered again.
    if (isJobCompletionSteerSuppressed(host.cwd, meta.id)) return;
    const status =
      meta.status === "exited"
        ? `exited with code ${meta.exitCode ?? "?"}`
        : meta.status === "killed"
          ? "was killed"
          : meta.status === "failed"
            ? "failed"
            : meta.status;
    const shown = (meta.displayCommand ?? meta.command).replace(/\s+/g, " ").trim().slice(0, 80);
    const failed = meta.status === "failed" || (meta.status === "exited" && meta.exitCode !== 0 && meta.exitCode != null);
    const emit = (tail?: string): void => {
      if (isJobCompletionSteerSuppressed(host.cwd, meta.id)) return;
      let msg = `Background job ${meta.id} (${shown}) ${status}.`;
      const snippet = tail?.trim();
      if (snippet) {
        msg += `\nLast output:\n${snippet.slice(-2000)}`;
        msg += `\nnext_offset: end (use bash_output with offset to page earlier log)`;
      } else if (failed) {
        msg += ` Use bash_output({ job_id: "${meta.id}" }) to read its output.`;
      } else {
        msg += ` Output attached when available; bash_output({ job_id: "${meta.id}" }) for full log.`;
      }
      host.emitSystemNotice({
        id: `bashjob_${meta.id}`,
        kind: "background_job_completion",
        text: `<background-result kind="shell" id="${meta.id}" state="${meta.status}">
${msg}
</background-result>`,
      });
    };
    // Always try to attach a short tail so the model need not poll.
    readJobLog(host.cwd, meta.id, 40)
      .then(emit)
      .catch(() => emit());
  };
  host.addJobListener(onJobCompletion(host.cwd, emitBashJobCompletion));
  // Durable-outbox recovery for shell jobs that reached a terminal state while
  // their owning session object was closed. `unknown`/stale-running rows are
  // deliberately excluded: a detached child cannot be truthfully declared done.
  for (const ownerId of jobOwnerIds(host)) {
    for (const meta of await recoverableJobCompletions(host.cwd, ownerId)) {
      emitBashJobCompletion(meta);
    }
  }
  const emitMediaJobCompletion = (meta: ImageJobMeta): void => {
    if (!sessionOwnsJob(host, meta.ownerSessionId)) return;
    // Image jobs carry no log to attach: the outcome is the saved file or
    // the error, both of which fit in the completion notice itself.
    const label = meta.kind === "video" ? "Video" : "Image";
    const state = meta.status === "done" ? "completed" : "failed";
    // Canonical multi-candidate paths with legacy single-path read tolerance.
    const paths = meta.resultPaths ?? (meta.resultPath ? [meta.resultPath] : []);
    const body =
      meta.status === "done"
        ? (() => {
            const dims = meta.width !== undefined ? ` (${meta.width}x${meta.height})` : "";
            const inspect =
              meta.kind === "video"
                ? "The user can play it in the workspace."
                : "The user can preview it in the workspace; read_image the file if you need to inspect it.";
            const saved =
              paths.length > 1 ? `saved ${paths.length} candidates: ${paths.map((p) => `\`${p}\``).join(", ")}` : `saved to \`${paths[0] ?? meta.outputRel}\``;
            return `${label} job ${meta.id} finished: ${saved}${dims}. ${inspect}`;
          })()
        : `${label} job ${meta.id} (${meta.promptExcerpt}) failed: ${meta.error ?? "unknown error"}. ` +
          "Tell the user and ask whether to retry — do not retry on your own.";
    host.emitSystemNotice({
      id: `mediajob_${meta.kind}_${meta.id}`,
      kind: "background_job_completion",
      text: `<background-result kind="${meta.kind}" id="${meta.id}" state="${state}">
${body}
</background-result>`,
      ...(meta.status === "done" && paths.length > 0
        ? {
            mediaKind: meta.kind,
            mediaPaths: paths,
            ...(meta.width !== undefined ? { mediaWidth: meta.width } : {}),
            ...(meta.height !== undefined ? { mediaHeight: meta.height } : {}),
          }
        : {}),
    });
  };
  host.addJobListener(onImageJobCompletion(host.cwd, emitMediaJobCompletion));
  // Durable-outbox recovery: a media job can finish after the owning session
  // object was disposed (the fetch belongs to the process, not the session
  // object). Its terminal metadata is recovered on reopen; emitSystemNotice
  // dedupes jobs already delivered before the close.
  for (const ownerId of jobOwnerIds(host)) {
    for (const meta of await recoverableImageJobCompletions(host.cwd, ownerId)) {
      emitMediaJobCompletion(meta);
    }
  }
  // Restart recovery for completion notices: the JSONL notice is the durable
  // outbox. If a process died after recording it but before its delivery turn,
  // queue the same engine-only wake now; the first successful request acks it.
  if (pendingSystemNotices(visibleHistory(host.persisted)).some((n) => n.kind.endsWith("_completion"))) {
    host.turns.queueSystemCompletionWake();
  }
}
