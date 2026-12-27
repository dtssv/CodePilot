// Crash/interruption recovery for persisted sessions. Reconstructs unfinished
// tool and nested-invocation lifecycles from the JSONL evidence, seals them
// without inventing side effects, and marks stale background jobs interrupted.

import { INTERRUPTED_RESULT, INTERRUPTED_SAFE_RESULT, NOT_STARTED_RESULT } from "@codepilot/agentloop/agentMessages.js";
import { effectiveReplayPolicy } from "@codepilot/kernel/types.js";
import { invocationForTool } from "@codepilot/kernel/toolInvocation.js";
import type { ToolErrorInfo, ToolInvocationInfo } from "@codepilot/contracts/blocks.js";
import type { Event, InterruptedRunInfo } from "@codepilot/contracts/events.js";
import { sessionPersistEvent as sessionPersistEventImpl } from "@codepilot/session-store/append.js";
import { flattenToolInvocationEvents } from "@codepilot/session-store/invocationLedger.js";
import { countResume } from "./sessionClaims.js";
import { foldSessionProjection, type SessionProjection } from "@codepilot/session-store/projection.js";
import { staleRunningBackgroundSubagentJobs } from "@codepilot/subagent/backgroundJobs.js";
import { visibleHistory } from "@codepilot/context/compaction.js";
import type { LifecycleHost } from "./sessionLifecycleTypes.js";

async function sessionSealOrphanedToolCalls(host: LifecycleHost): Promise<{
  count: number;
  tools: import("@codepilot/contracts/events.js").InterruptedSealedTool[];
  nestedInvocations: import("@codepilot/contracts/events.js").InterruptedSealedInvocation[];
}> {
  const callNames = new Map<string, string>();
  const assistantCallIds = new Set<string>();
  const callInvocations = new Map<string, ToolInvocationInfo>();
  const answered = new Set<string>();
  const toolResults = new Map<string, { isError: boolean; error?: ToolErrorInfo | undefined }>();
  const started = new Set<string>();
  interface InvocationLifecycleRow {
    invocationId: string;
    parentToolCallId?: string | undefined;
    subagentSessionId?: string | undefined;
    subagentParentSessionId?: string | undefined;
    subagentParentToolCallId?: string | undefined;
    name: string;
    invocation?: ToolInvocationInfo | undefined;
  }
  const invocationStarted = new Map<string, InvocationLifecycleRow>();
  const invocationFinished = new Map<string, { ok?: boolean | undefined; error?: ToolErrorInfo | undefined }>();
  const invocationLifecycleKey = (row: { invocationId: string; parentToolCallId?: string | undefined; subagentSessionId?: string | undefined }): string =>
    `${row.subagentSessionId ?? "main"}:${row.parentToolCallId ?? "root"}:${row.invocationId}`;
  for (const flat of flattenToolInvocationEvents(host.events)) {
    const event = flat.event;
    if (event.type !== "tool_invocation") continue;
    const row = {
      invocationId: event.invocationId,
      ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
      ...(flat.subagentSessionId ? { subagentSessionId: flat.subagentSessionId } : {}),
      ...(flat.subagentParentSessionId ? { subagentParentSessionId: flat.subagentParentSessionId } : {}),
      ...(flat.subagentParentToolCallId ? { subagentParentToolCallId: flat.subagentParentToolCallId } : {}),
      name: event.name,
      ...(event.invocation ? { invocation: event.invocation } : {}),
    };
    const key = invocationLifecycleKey(row);
    if (event.phase === "started") {
      invocationStarted.set(key, row);
    } else {
      invocationFinished.set(key, {
        ...(event.ok !== undefined ? { ok: event.ok } : {}),
        ...(event.error ? { error: event.error } : {}),
      });
    }
  }
  for (const e of host.events) {
    if (e.type === "tool_call") {
      if (!callNames.has(e.id)) callNames.set(e.id, e.name);
      if (e.invocation && !callInvocations.has(e.id)) callInvocations.set(e.id, e.invocation);
    } else if (e.type === "message" && e.role === "assistant") {
      for (const b of e.content) {
        if (b.type === "tool_use") {
          assistantCallIds.add(b.id);
          if (!callNames.has(b.id)) callNames.set(b.id, b.name);
        }
      }
    } else if (e.type === "tool_result") {
      answered.add(e.toolCallId);
      toolResults.set(e.toolCallId, {
        isError: e.isError === true,
        ...(e.error ? { error: e.error } : {}),
      });
    } else if (e.type === "tool_started") {
      started.add(e.toolCallId);
    }
  }
  const sealedTools: import("@codepilot/contracts/events.js").InterruptedSealedTool[] = [];
  for (const [id, name] of callNames) {
    if (answered.has(id)) continue;
    const canonicalTerminal = invocationFinished.get(`main:root:${id}`);
    // Retry regeneration discards the partial assistant message but cannot
    // retract the already appended streamed tool_call row. Its canonical
    // terminal row is the stronger evidence; without a model-visible tool_use
    // there is nothing to pair and no new interruption to invent.
    if (canonicalTerminal?.error?.code === "superseded" && !assistantCallIds.has(id)) continue;
    let content = NOT_STARTED_RESULT;
    const def = host.toolRegistry.get(name);
    let error: ToolErrorInfo = {
      code: "interrupted",
      retryable: true,
      origin: "runtime",
    };
    if (!started.has(id) && canonicalTerminal?.error) {
      error = canonicalTerminal.error;
      if (error.code === "permission_denied") {
        content =
          "[interrupted: this tool call was denied by permissions before execution. Do not re-issue it unless the permission decision or approach changes.]";
      } else if (error.code === "hook_blocked") {
        content = "[interrupted: this tool call was blocked by a hook before execution. Change the approach instead of re-issuing the same call.]";
      } else if (error.code === "validation_failed") {
        content = "[interrupted: this tool call never executed because its arguments were invalid. Correct the arguments before re-issuing it.]";
      } else if (error.code === "superseded") {
        content = "[interrupted: this tool call was superseded before execution, so it had no effect. Re-issue it only if it is still needed.]";
      } else if (error.code === "cancelled") {
        content = "[interrupted: this tool call was cancelled before execution, so it had no effect. Re-issue it only if the user still wants it.]";
      }
    }
    if (started.has(id)) {
      const safe = effectiveReplayPolicy(def) === "safe";
      content = safe ? INTERRUPTED_SAFE_RESULT : INTERRUPTED_RESULT;
      error = safe ? { code: "interrupted", retryable: true, origin: "runtime" } : { code: "outcome_unknown", retryable: false, origin: "runtime" };
    }
    const ev: Event = {
      type: "tool_result",
      toolCallId: id,
      name,
      content,
      isError: true,
      error,
      invocation: callInvocations.get(id) ?? invocationForTool(def),
    };
    host.appendEvent(ev);
    await sessionPersistEventImpl(host, ev).catch(() => undefined);
    host.auditLogger?.onEvent(ev);
    toolResults.set(id, { isError: true, error });
    sealedTools.push({
      toolCallId: id,
      name,
      error,
      ...(ev.invocation ? { invocation: ev.invocation } : {}),
    });
  }
  const sealedNestedInvocations: import("@codepilot/contracts/events.js").InterruptedSealedInvocation[] = [];
  for (const [key, row] of invocationStarted) {
    if (invocationFinished.has(key)) continue;
    const def = host.toolRegistry.get(row.name);
    // A canonical started row means execution had begun. A read-safe tool may
    // be retried; anything else (including a missing registry entry, where we
    // cannot prove safety) must remain outcome-unknown rather than silently
    // inviting a duplicate side effect.
    const safe = def !== undefined && effectiveReplayPolicy(def) === "safe";
    const error: ToolErrorInfo = safe
      ? { code: "interrupted", retryable: true, origin: "runtime" }
      : { code: "outcome_unknown", retryable: false, origin: "runtime" };
    const invocation = row.invocation ?? invocationForTool(def);
    // A direct top-level invocation may already have a real (or recovery-sealed)
    // tool_result even when its canonical finished row never reached disk. That
    // result is stronger evidence than the conservative fallback; nested rows
    // have no separate model-visible result and remain replay-policy based.
    const directResult = row.parentToolCallId === undefined ? toolResults.get(row.invocationId) : undefined;
    const resultError = directResult?.error;
    const ev: Event = {
      type: "tool_invocation",
      invocationId: row.invocationId,
      ...(row.parentToolCallId ? { parentToolCallId: row.parentToolCallId } : {}),
      ...(row.subagentSessionId ? { subagentSessionId: row.subagentSessionId } : {}),
      ...(row.subagentParentSessionId ? { subagentParentSessionId: row.subagentParentSessionId } : {}),
      ...(row.subagentParentToolCallId ? { subagentParentToolCallId: row.subagentParentToolCallId } : {}),
      name: row.name,
      phase: "finished",
      invocation,
      ok: directResult ? !directResult.isError : false,
      ...(directResult ? (resultError ? { error: resultError } : {}) : { error }),
    };
    host.appendEvent(ev);
    await sessionPersistEventImpl(host, ev).catch(() => undefined);
    host.auditLogger?.onEvent(ev);
    if (row.parentToolCallId || row.subagentSessionId) {
      sealedNestedInvocations.push({
        invocationId: row.invocationId,
        ...(row.parentToolCallId ? { parentToolCallId: row.parentToolCallId } : {}),
        ...(row.subagentSessionId ? { subagentSessionId: row.subagentSessionId } : {}),
        ...(row.subagentParentSessionId ? { subagentParentSessionId: row.subagentParentSessionId } : {}),
        ...(row.subagentParentToolCallId ? { subagentParentToolCallId: row.subagentParentToolCallId } : {}),
        name: row.name,
        error,
        ...(invocation ? { invocation } : {}),
      });
    }
  }
  return {
    count: sealedTools.length,
    tools: sealedTools,
    nestedInvocations: sealedNestedInvocations,
  };
}

/** Count sealed interrupts for the same fingerprint in the last `windowMs`. */
function countRecentRestarts(events: readonly Event[], fingerprint: string | undefined, windowMs: number, now = Date.now()): number {
  return countResume(events, fingerprint, { windowMs, now });
}

export async function sessionReconcileStaleStatus(host: LifecycleHost): Promise<void> {
  if (host.readOnly) return;
  const projected: SessionProjection = foldSessionProjection(host.events);
  const lastStatus: string | null = projected.run.lastStatus;
  const lastClaim = projected.run.lastClaim;
  if (lastStatus === "running" || lastStatus === "waiting_permission") {
    const sealed = await sessionSealOrphanedToolCalls(host);
    const ev: Event = { type: "status", status: "idle" };
    host.appendEvent(ev);
    await sessionPersistEventImpl(host, ev).catch(() => undefined);
    host.setResumedFromInterrupt(true);
    const limit = host.config.resumeInterruptedRestartLimit ?? 3;
    const recent = countRecentRestarts(host.events, lastClaim?.fingerprint, 10 * 60_000);
    // +1 for this seal — if we've already hit the limit including this one,
    // mark restartLimited so auto-resume stays off.
    const restartLimited = recent >= limit;
    const recovery: InterruptedRunInfo = {
      sessionId: host.id,
      ...(lastClaim
        ? {
            claim: {
              executionId: lastClaim.executionId,
              turn: lastClaim.turn,
              model: lastClaim.model,
              startedAt: lastClaim.startedAt,
              lastSeq: lastClaim.lastSeq,
              phase: lastClaim.phase,
              fingerprint: lastClaim.fingerprint,
            },
          }
        : {}),
      sealedToolCalls: sealed.count,
      sealedTools: sealed.tools,
      sealedNestedInvocations: sealed.nestedInvocations,
      ...(restartLimited ? { restartLimited: true } : {}),
    };
    host.setInterruptedRecovery(recovery);
    host.notify({ type: "interrupted_run", ...recovery });
  } else {
    // A run that ended cleanly can still have left a tool_use without a result
    // (older builds dropped the batch on a user stop or mid-stream steer; a
    // tool may even have run). Pair each one now with the same started-marker
    // rule — never-started = safe to retry, started = outcome UNKNOWN — so the
    // JSONL stays self-consistent for replay/export and the UI does not show a
    // forever-running row. Not a crash: no interrupted_run is surfaced.
    await sessionSealOrphanedToolCalls(host);
  }
}

/** Reconcile persisted background jobs whose process died while they were
 * still marked running. The writer lease proves no other live writer owns this
 * session in this process; a live registry entry is the only exception. */
export async function sessionReconcileBackgroundSubagents(host: LifecycleHost): Promise<void> {
  if (host.readOnly) return;
  const stale = staleRunningBackgroundSubagentJobs(visibleHistory(host.persisted), host.backgroundSubagents.list());
  for (const job of stale) {
    const ev: Event = {
      type: "subagent",
      parentToolCallId: job.parentToolCallId,
      index: job.index,
      objective: job.objective,
      sessionId: job.sessionId,
      ...(job.runSeq !== undefined ? { runSeq: job.runSeq } : {}),
      background: true,
      state: "interrupted",
      ts: Date.now(),
    };
    host.appendEvent(ev);
    await sessionPersistEventImpl(host, ev).catch(() => undefined);
    host.notify(ev);
  }
}
