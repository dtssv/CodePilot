// Session init/dispose and lifecycle-only helpers. Extracted from Session (move-only split).

import { adoptDetachedOnInit } from "./sessionAdoption.js";
import { pendingSystemNotices } from "./systemNotices.js";
import { sessionPrompt } from "./session-prompt.js";
import { recordAdoptedUsage } from "./usageAccounting.js";
import { randomUUID } from "node:crypto";
import {
  INTERRUPTED_RESULT,
  INTERRUPTED_SAFE_RESULT,
  NOT_STARTED_RESULT,
} from "@codepilot/agentloop/agent-messages.js";
import { effectiveReplayPolicy } from "@codepilot/toolkernel/types.js";
import { invocationForTool } from "@codepilot/toolkernel/toolInvocation.js";
import { discoverCustomAgents, type CustomAgent } from "@codepilot/skills/customAgents.js";
import { discoverSkills } from "@codepilot/skills/skills.js";
import { AuditLogger } from "@codepilot/telemetry/audit.js";
import type { RedactionPattern } from "@codepilot/trust/redact.js";
import type { McpManager } from "../mcp/mcp.js";
import type { McpServerRequestHandler } from "@codepilot/mcp/mcp-types.js";
import { StaticSkillStore, type SkillToolHandle } from "@codepilot/tools/skill.js";
import { BackgroundSubagentRegistry } from "../tools/index.js";
import type { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import type { ToolErrorInfo, ToolInvocationInfo } from "@codepilot/contracts/blocks.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, FollowUpItem, InterruptedRunInfo } from "@codepilot/contracts/events.js";
import type { SessionOptions } from "@codepilot/contracts/session.js";
import type { ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import type { PersistentShell } from "@codepilot/sandbox/persistentShell.js";
import type { LspManager } from "@codepilot/workspace/lsp.js";
import { ensureProjectState, projectStatePath } from "@codepilot/paths/projectState.js";
import { getTracer } from "@codepilot/telemetry/telemetry.js";
import { readGitBranch } from "@codepilot/session-store/eventMeta.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import {
  makeCheckpointHook,
  readCheckpoint,
  type CheckpointHook,
} from "./checkpoints.js";
import { registerSessionBuiltins, type BuiltinHost } from "./session-builtins.js";
import {
  type PersistHost,
} from "./session-rehydrate.js";
import { sessionPersistEvent as sessionPersistEventImpl } from "@codepilot/session-store/append.js";
import { startMcp as startMcpImpl, formatInboundNotification } from "../mcp/sessionBind.js";
export { sessionReload as sessionReloadImpl, type ReloadHost, type ReloadReport } from "./sessionReload.js";
import { acquireSessionLock, type SessionLease } from "./sessionLock.js";
import { persistSessionCwd } from "./session-utils.js";
import type { BoundedSinkQueue } from "@codepilot/session-store/sink.js";
import { restoreInboxState } from "./session-inbox.js";
import { emitFollowUp, type SteeringItem } from "./session-steer.js";
import { countResume } from "./session-claims.js";
import { foldSessionProjection, type SessionProjection } from "./projection.js";
import { flattenToolInvocationEvents } from "./invocationLedger.js";
import { staleRunningBackgroundSubagentJobs } from "@codepilot/subagent/backgroundJobs.js";
import { visibleHistory } from "@codepilot/context/compaction.js";
export type { CancelHost } from "./session-cancel.js";
import { wireJobCompletionNoticeRecovery } from "./sessionJobCompletions.js";
export { sessionCancelImpl, sessionWaitUntilIdleImpl } from "./session-cancel.js";
import { sessionStartNetProxyIfConfigured } from "@codepilot/workspace/sessionNetProxy.js";

export type LifecycleHost = PersistHost & {
  disposed: boolean;
  readOnly: boolean;
  lockIdentity?: SessionOptions["lockIdentity"];
  writerLease: SessionLease | null;
  redactPatterns: readonly RedactionPattern[];
  hooks: HookEngine;
  mcp: McpManager | null;
  mcpReady: Promise<McpManager | null>;
  mcpUnregisterRequestHandler: (() => void) | null;
  mcpUnregisterToolsChanged: (() => void) | null;
  mcpUnregisterNotification: (() => void) | null;
  mcpRequestHandler: McpServerRequestHandler | null;
  pluginAgentDirs: string[];
  pluginSkillDirs: string[];
  skillToolHandle: SkillToolHandle | null;
  checkpointHook: CheckpointHook | null;
  jobListeners: Array<() => void>;
  listeners: Set<(e: Event) => void>;
  auditLogger: AuditLogger | null;
  interruptedRecovery?: InterruptedRunInfo;
  followUpQueue: FollowUpItem[];
  claimedFollowUps: import("@codepilot/contracts/events.js").ClaimedFollowUpItem[];
  steeringQueue: SteeringItem[];
  claimedSteering: import("./session-steer.js").ClaimedSteeringItem[];
  persistInbox(): void;
  nextAdmissionSeq(): number;
  ensureAdmissionSeqFloor(seq: number): void;
  backgroundSubagents: BackgroundSubagentRegistry;
  pendingCheckpoint: Promise<void> | null;
  eventSink: BoundedSinkQueue | undefined;
  lspManager: LspManager | null;
  netProxy: import("@codepilot/workspace/netProxy.js").RunningNetProxy | null;
  mitmCa: import("@codepilot/workspace/mitmCa.js").MitmCa | null;
  persistentShell: PersistentShell | null;
  artifacts: ArtifactStore;
  sandboxResolution: ResolvedSandbox;
  config: CodepilotConfig;
  onMcpOpenAuthUrl?: SessionOptions["onMcpOpenAuthUrl"];
  onMcpServerRequest?: SessionOptions["onMcpServerRequest"];
  loadFromDisk(): Promise<void>;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" }): Promise<void>;
  steerSystem(text: string): void;
  emitSystemNotice(input: { id: string; kind: string; text: string }): void;
  systemCompletionWakePending: boolean;
  persistEvent(ev: Event): Promise<void>;
  lifecycle: Pick<import("./sessionDomains.js").SessionLifecycleDomain, "canResumeInterrupted" | "resumeInterrupted" | "cancel">;
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "isBusy" | "queueSystemCompletionWake">;
  deliverBackgroundCompletion(meta: import("../tools/index.js").BackgroundSubagentMeta): void;
  notify(e: Event): void;
  cancelCacheWarm(): void;
  cancelPrecompact(): void;
};

function sessionRegisterBuiltins(host: LifecycleHost): void {
  registerSessionBuiltins(host as LifecycleHost & import("./session-builtins.js").BuiltinHost);
}

/** MCP boot adapter — exported for the reload path's late boot, which passes
 * the freshly re-read config so servers added mid-session actually start. */
export async function sessionStartMcp(
  host: LifecycleHost,
  configOverride?: LifecycleHost["config"],
): Promise<McpManager | null> {
  return startMcpImpl({
    config: configOverride ?? host.config,
    cwd: host.cwd,
    mcpTrustFile: projectStatePath(host.cwd, "mcp-trust.json"),
    onMcpOpenAuthUrl: host.onMcpOpenAuthUrl,
    onMcpServerRequest: host.onMcpServerRequest,
    withToolRegistry: (fn) => fn(host.toolRegistry),
    setMcpRequestHandlerCleanup: (unregister) => {
      host.mcpUnregisterRequestHandler = unregister;
    },
    setMcpRequestHandler: (handler) => {
      host.mcpRequestHandler = handler;
    },
    setMcpToolsChangedCleanup: (unregister) => {
      host.mcpUnregisterToolsChanged = unregister;
    },
    onMcpInboundNotification: (server, method, params) => {
      host.steerSystem(formatInboundNotification(server, method, params));
    },
    onMcpToolDrift: (_server, notice) => {
      host.steerSystem(notice);
    },
    setMcpNotificationCleanup: (unregister) => {
      host.mcpUnregisterNotification = unregister;
    },
  });
}

async function sessionSealOrphanedToolCalls(
  host: LifecycleHost,
): Promise<{
  count: number;
  tools: import("@codepilot/contracts/events.js").InterruptedSealedTool[];
  nestedInvocations: import("@codepilot/contracts/events.js").InterruptedSealedInvocation[];
}> {
  const callNames = new Map<string, string>();
  const assistantCallIds = new Set<string>();
  const callInvocations = new Map<string, ToolInvocationInfo>();
  const answered = new Set<string>();
  const toolResults = new Map<string, { isError: boolean; error?: ToolErrorInfo }>();
  const started = new Set<string>();
  interface InvocationLifecycleRow {
    invocationId: string;
    parentToolCallId?: string;
    subagentSessionId?: string;
    subagentParentSessionId?: string;
    subagentParentToolCallId?: string;
    name: string;
    invocation?: ToolInvocationInfo;
  }
  const invocationStarted = new Map<string, InvocationLifecycleRow>();
  const invocationFinished = new Map<string, { ok?: boolean; error?: ToolErrorInfo }>();
  const invocationLifecycleKey = (row: {
    invocationId: string;
    parentToolCallId?: string;
    subagentSessionId?: string;
  }): string => `${row.subagentSessionId ?? "main"}:${row.parentToolCallId ?? "root"}:${row.invocationId}`;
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
        content = "[interrupted: this tool call was denied by permissions before execution. Do not re-issue it unless the permission decision or approach changes.]";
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
      error = safe
        ? { code: "interrupted", retryable: true, origin: "runtime" }
        : { code: "outcome_unknown", retryable: false, origin: "runtime" };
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
    host.events.push(ev);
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
    const directResult = row.parentToolCallId === undefined
      ? toolResults.get(row.invocationId)
      : undefined;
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
      ...(directResult
        ? resultError
          ? { error: resultError }
          : {}
        : { error }),
    };
    host.events.push(ev);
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
  return { count: sealedTools.length, tools: sealedTools, nestedInvocations: sealedNestedInvocations };
}

/** Count sealed interrupts for the same fingerprint in the last `windowMs`. */
function countRecentRestarts(
  events: Event[],
  fingerprint: string | undefined,
  windowMs: number,
  now = Date.now(),
): number {
  return countResume(events, fingerprint, { windowMs, now });
}

async function sessionReconcileStaleStatus(host: LifecycleHost): Promise<void> {
  if (host.readOnly) return;
  const projected: SessionProjection = foldSessionProjection(host.events);
  const lastStatus: string | null = projected.run.lastStatus;
  const lastClaim = projected.run.lastClaim;
  if (lastStatus === "running" || lastStatus === "waiting_permission") {
    const sealed = await sessionSealOrphanedToolCalls(host);
    const ev: Event = { type: "status", status: "idle" };
    host.events.push(ev);
    await sessionPersistEventImpl(host, ev).catch(() => undefined);
    host.resumedFromInterrupt = true;
    const limit = host.config.resumeInterruptedRestartLimit ?? 3;
    const recent = countRecentRestarts(
      host.events,
      lastClaim?.fingerprint,
      10 * 60_000,
    );
    // +1 for this seal — if we've already hit the limit including this one,
    // mark restartLimited so auto-resume stays off.
    const restartLimited = recent >= limit;
    host.interruptedRecovery = {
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
    host.notify({ type: "interrupted_run", ...host.interruptedRecovery });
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
async function sessionReconcileBackgroundSubagents(host: LifecycleHost): Promise<void> {
  if (host.readOnly) return;
  const stale = staleRunningBackgroundSubagentJobs(
    visibleHistory(host.persisted),
    host.backgroundSubagents.list(),
  );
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
    host.events.push(ev);
    await sessionPersistEventImpl(host, ev).catch(() => undefined);
    host.notify(ev);
  }
}

function sessionEnsureAuditLogger(host: LifecycleHost): void {
  if (!host.config.audit || host.auditLogger) return;
  const dir = typeof host.config.audit === "object" ? host.config.audit.dir : undefined;
  const logger = new AuditLogger(host.id, { ...(dir ? { dir } : {}), redactPatterns: host.redactPatterns });
  host.auditLogger = logger;
  host.listeners.add(logger.onEvent);
}

async function sessionInitAfterLease(host: LifecycleHost): Promise<void> {
  await ensureProjectState(host.cwd, { sessionId: host.id });
  await host.artifacts.init();
  await sessionStartNetProxyIfConfigured(host, (e) => {
    if (host.disposed) return;
    const ev: Event = {
      type: "net_proxy",
      kind: e.kind,
      host: e.host,
      ...(e.port !== undefined ? { port: e.port } : {}),
      ...(e.header !== undefined ? { header: e.header } : {}),
      ...(e.source !== undefined ? { source: e.source } : {}),
      ...(e.attempts !== undefined ? { attempts: e.attempts } : {}),
      ...(e.failures !== undefined ? { failures: e.failures } : {}),
      ts: Date.now(),
    };
    host.events.push(ev);
    void sessionPersistEventImpl(host, ev).catch(() => undefined);
    host.notify(ev);
  });
  sessionRegisterBuiltins(host);
  await host.loadFromDisk();
  await restoreInboxState(host);
  sessionEnsureAuditLogger(host);
  await sessionReconcileStaleStatus(host);
  await sessionReconcileBackgroundSubagents(host);
  // Fresh drafts skip the sidecar: with lazy materialization the file does
  // not exist yet, and a never-prompted session must leave no on-disk trace.
  // The sidecar is written when the first substantive event materializes the
  // session (see sessionPersistEvent).
  if ((host.persisted?.length ?? 0) > 0) {
    await persistSessionCwd(host.id, host.cwd).catch(() => undefined);
  }
  host.gitBranchCache = readGitBranch(host.cwd);
  host.mcpReady = sessionStartMcp(host)
    .then(async (mcp) => {
      if (host.disposed) {
        host.mcpUnregisterRequestHandler?.();
        host.mcpUnregisterRequestHandler = null;
        host.mcpRequestHandler = null;
        host.mcpUnregisterToolsChanged?.();
        host.mcpUnregisterToolsChanged = null;
        host.mcpUnregisterNotification?.();
        host.mcpUnregisterNotification = null;
        const { releaseSharedMcp } = await import("../mcp/mcp-pool.js");
        await releaseSharedMcp(mcp);
        return null;
      }
      host.mcp = mcp;
      await host.rebuildSystemPrompt().catch(() => undefined);
      return mcp;
    })
    .catch((err) => {
      process.stderr.write(
        `[session] MCP background start failed: ${(err as Error).message}\n`,
      );
      return null;
    });
  await host.hooks.loadTrustedHashes();
  host.customAgents = await discoverCustomAgents(host.cwd, {
    extraDirs: host.pluginAgentDirs,
  }).catch(() => new Map<string, CustomAgent>());
  const skillsCfg = host.config.skills;
  if (skillsCfg?.enabled === false) {
    host.discoveredSkills = [];
  } else {
    const configuredDirs = (skillsCfg?.dirs ?? []).filter(
      (d): d is string => typeof d === "string" && d.trim().length > 0,
    );
    host.discoveredSkills = await discoverSkills(host.cwd, {
      extraDirs: [...host.pluginSkillDirs, ...configuredDirs],
      ...(skillsCfg?.disabled ? { disabledNames: skillsCfg.disabled } : {}),
    }).catch(() => []);
  }
  host.skillToolHandle?.setStore(new StaticSkillStore(host.discoveredSkills));
  await host.rebuildSystemPrompt();
  host.checkpointHook = makeCheckpointHook(host.cwd, host.id);
  if (host.events.length > 0) {
    host.checkpointHook.lastCheckpointAt = host.events.length;
  }
  const existing = await readCheckpoint(host.cwd, host.id);
  if (existing) {
    const headerMatch = existing.match(/^#\s+(.+)$/m);
    if (headerMatch) {
      const candidate = headerMatch[1]!.replace(/^Checkpoint for\s+/, "").trim();
      if (candidate) host.title = candidate;
    }
  }
  const resumed = host.events.length > 0;
  if (host.hooks.hasHooks("Setup")) {
    await host.hooks
      .runSetup({ resumed, sessionId: host.id })
      .catch(() => undefined);
  }
  const source = resumed ? "resume" : "startup";
  await host.hooks.runSessionStart(source).catch(() => undefined);
  await wireJobCompletionNoticeRecovery(host);
  sessionEnsureAuditLogger(host);
}


export async function sessionInit(host: LifecycleHost): Promise<void> {
  if (!host.readOnly) {
    host.writerLease = acquireSessionLock(host.id, {
      ...(host.lockIdentity?.host ? { host: host.lockIdentity.host } : {}),
      ...(host.lockIdentity?.url ? { url: host.lockIdentity.url } : {}),
      ...(host.lockIdentity?.token ? { token: host.lockIdentity.token } : {}),
    });
  }
  try {
    await sessionInitAfterLease(host);
    adoptDetachedOnInit(host);
    // Opt-in auto-Continue after crash recovery (default off). Respects the
    // restart-limit crash-loop guard; manual resumeInterrupted() still works.
    if (
      host.config.resumeInterruptedTurns === true &&
      host.lifecycle.canResumeInterrupted() &&
      host.interruptedRecovery?.restartLimited !== true
    ) {
      void host.lifecycle.resumeInterrupted().catch((err) => {
        process.stderr.write(
          `[session] resumeInterrupted auto-continue failed: ${(err as Error).message}\n`,
        );
      });
    }
  } catch (err) {
    try {
      host.writerLease?.release();
    } catch {
      /* reclaim handles a leftover lock */
    }
    host.writerLease = null;
    throw err;
  }
}


export async function sessionDispose(host: LifecycleHost): Promise<void> {
  host.disposed = true;
  // SessionEnd hooks run before any teardown so prompt/agent handlers still
  // have a live provider, and a hook failure can never interrupt disposal.
  try {
    const end = await host.hooks.runSessionEnd({ sessionId: host.id });
    for (const w of end.warnings) {
      process.stderr.write(`[hooks] ${w}\n`);
    }
  } catch {
    /* a hook engine failure must never interrupt disposal */
  }
  // Leave the inbox sidecar on disk — pending steers/follow-ups must survive
  // process restart / session reopen. Only session delete clears it.
  host.followUpQueue = [];
  host.steeringQueue = [];
  host.backgroundSubagents.interruptAll();
  await getTracer().flush().catch(() => undefined);
  if (host.pendingCheckpoint) {
    await host.pendingCheckpoint.catch(() => undefined);
  }
  if (host.eventSink) {
    const sink = host.eventSink;
    host.eventSink = undefined;
    await sink.close().catch(() => undefined);
  }
  host.cancelCacheWarm();
  host.cancelPrecompact();
  host.lifecycle.cancel();
  if (host.auditLogger) {
    const logger = host.auditLogger;
    host.auditLogger = null;
    await logger.flushWrites().catch(() => undefined);
  }
  host.listeners.clear();
  for (const off of host.jobListeners) {
    try {
      off();
    } catch {
      /* ignore */
    }
  }
  host.jobListeners = [];
  if (host.lspManager) {
    const mgr = host.lspManager;
    host.lspManager = null;
    void mgr.stopAll().catch(() => undefined);
  }
  if (host.netProxy) {
    const proxy = host.netProxy;
    host.netProxy = null;
    void proxy.close().catch(() => undefined);
  }
  if (host.persistentShell) {
    host.persistentShell.close();
    host.persistentShell = null;
  }
  const mcp = host.mcp;
  host.mcp = null;
  host.mcpReady = Promise.resolve(null);
  host.mcpUnregisterRequestHandler?.();
  host.mcpUnregisterRequestHandler = null;
  host.mcpRequestHandler = null;
  host.mcpUnregisterToolsChanged?.();
  host.mcpUnregisterToolsChanged = null;
  host.mcpUnregisterNotification?.();
  host.mcpUnregisterNotification = null;
  if (mcp) {
    const { releaseSharedMcp } = await import("../mcp/mcp-pool.js");
    await releaseSharedMcp(mcp);
  }
  try {
    host.writerLease?.release();
  } catch {
    /* best-effort — a crashed-owner reclaim handles a leftover lock */
  }
  host.writerLease = null;
}
