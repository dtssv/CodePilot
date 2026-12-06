// Session init/dispose and lifecycle-only helpers. Extracted from Session (move-only split).

import { randomUUID } from "node:crypto";
import {
  INTERRUPTED_RESULT,
  INTERRUPTED_SAFE_RESULT,
  NOT_STARTED_RESULT,
} from "../agent/agent-messages.js";
import { effectiveReplayPolicy } from "../tools/types.js";
import { invocationForTool } from "../tools/toolInvocation.js";
import { discoverCustomAgents, type CustomAgent } from "../skills/customAgents.js";
import { discoverSkills } from "../skills/skills.js";
import { AuditLogger } from "../telemetry/audit.js";
import type { RedactionPattern } from "../permissions/redact.js";
import type { McpManager } from "../mcp/mcp.js";
import type { McpServerRequestHandler } from "../mcp/mcp-types.js";
import {
  onJobCompletion,
  readJobLog,
  isJobCompletionSteerSuppressed,
} from "../tools/bashJobs.js";
import { onImageJobCompletion } from "../tools/imageJobs.js";
import { StaticSkillStore, type SkillToolHandle } from "../tools/skill.js";
import { BackgroundSubagentRegistry } from "../tools/index.js";
import type { ArtifactStore } from "../tools/artifacts.js";
import type {
  CodepilotConfig,
  Event,
  FollowUpItem,
  InterruptedRunInfo,
  SessionOptions,
  ToolErrorInfo,
  ToolInvocationInfo,
} from "../types.js";
import type { ResolvedSandbox } from "../sandbox/sandbox.js";
import type { PersistentShell } from "../sandbox/persistentShell.js";
import type { LspManager } from "../workspace/lsp.js";
import { ensureProjectState, projectStatePath } from "../paths/projectState.js";
import { getTracer } from "../telemetry/telemetry.js";
import { readGitBranch } from "../telemetry/eventMeta.js";
import { HookEngine } from "../hooks/hooks.js";
import {
  makeCheckpointHook,
  readCheckpoint,
  type CheckpointHook,
} from "./checkpoints.js";
import { registerSessionBuiltins, type BuiltinHost } from "./session-builtins.js";
import {
  sessionPersistEvent as sessionPersistEventImpl,
  type PersistHost,
} from "./session-persist.js";
import { startMcp as startMcpImpl, formatInboundNotification } from "../mcp/sessionBind.js";
export { sessionReload as sessionReloadImpl, type ReloadHost, type ReloadReport } from "./sessionReload.js";
import { acquireSessionLock, type SessionLease } from "./sessionLock.js";
import { persistSessionCwd } from "./session-utils.js";
import type { BoundedSinkQueue } from "./sessionSink.js";
import { loadSessionInbox, reconcileClaimedFollowUps, reconcileClaimedSteering } from "./session-inbox.js";
import { emitFollowUp, type SteeringItem } from "./session-steer.js";
import { countResume } from "./session-claims.js";
import { flattenToolInvocationEvents } from "./invocationLedger.js";
import { staleRunningBackgroundSubagentJobs } from "../subagent/backgroundJobs.js";
import { visibleHistory } from "../compaction/compaction.js";
import { sessionStartNetProxyIfConfigured } from "../workspace/sessionNetProxy.js";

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
  claimedFollowUps: import("../types.js").ClaimedFollowUpItem[];
  steeringQueue: SteeringItem[];
  claimedSteering: import("./session-steer.js").ClaimedSteeringItem[];
  persistInbox(): void;
  nextAdmissionSeq(): number;
  ensureAdmissionSeqFloor(seq: number): void;
  backgroundSubagents: BackgroundSubagentRegistry;
  pendingCheckpoint: Promise<void> | null;
  eventSink: BoundedSinkQueue | undefined;
  lspManager: LspManager | null;
  netProxy: import("../workspace/netProxy.js").RunningNetProxy | null;
  mitmCa: import("../workspace/mitmCa.js").MitmCa | null;
  persistentShell: PersistentShell | null;
  artifacts: ArtifactStore;
  sandbox: ResolvedSandbox;
  config: CodepilotConfig;
  onMcpOpenAuthUrl?: SessionOptions["onMcpOpenAuthUrl"];
  onMcpServerRequest?: SessionOptions["onMcpServerRequest"];
  loadFromDisk(): Promise<void>;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" }): Promise<void>;
  steerSystem(text: string): void;
  notify(e: Event): void;
  cancel(): void;
  cancelCacheWarm(): void;
  cancelPrecompact(): void;
};

function sessionRegisterBuiltins(host: LifecycleHost): void {
  registerSessionBuiltins(host as unknown as BuiltinHost);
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
  tools: import("../types.js").InterruptedSealedTool[];
  nestedInvocations: import("../types.js").InterruptedSealedInvocation[];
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
  const sealedTools: import("../types.js").InterruptedSealedTool[] = [];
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
  const sealedNestedInvocations: import("../types.js").InterruptedSealedInvocation[] = [];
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
  let lastStatus: string | null = null;
  let lastClaim: Extract<Event, { type: "status" }>["claim"] | undefined;
  for (const e of host.events) {
    if (e.type === "status") {
      lastStatus = e.status;
      if (e.claim) lastClaim = e.claim;
    }
  }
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

export async function sessionInitAfterLease(host: LifecycleHost): Promise<void> {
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
  await sessionLoadInbox(host);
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
  host.jobListeners.push(
    onJobCompletion(host.cwd, (meta) => {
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
      const failed =
        meta.status === "failed" ||
        (meta.status === "exited" && meta.exitCode !== 0 && meta.exitCode != null);
      const emit = (tail?: string): void => {
        if (isJobCompletionSteerSuppressed(host.cwd, meta.id)) return;
        let msg = `Background job ${meta.id} (${shown}) ${status}.`;
        const snippet = tail?.trim();
        if (snippet) {
          msg += `\nLast output:\n${snippet.slice(-4096)}`;
          msg += `\nnext_offset: end (use bash_output with offset to page earlier log)`;
        } else if (failed) {
          msg += ` Use bash_output({ job_id: "${meta.id}" }) to read its output.`;
        } else {
          msg += ` Output attached when available; bash_output({ job_id: "${meta.id}" }) for full log.`;
        }
        host.steerSystem(msg);
      };
      // Always try to attach a short tail so the model need not poll.
      readJobLog(host.cwd, meta.id, 40).then(emit).catch(() => emit());
    }),
  );
  host.jobListeners.push(
    onImageJobCompletion(host.cwd, (meta) => {
      // Image jobs carry no log to attach: the outcome is the saved file or
      // the error, both of which fit in the steer itself.
      const label = meta.kind === "video" ? "Video" : "Image";
      if (meta.status === "done") {
        const dims = meta.width !== undefined ? ` (${meta.width}x${meta.height})` : "";
        const inspect = meta.kind === "video"
          ? "The user can play it in the workspace."
          : "The user can preview it in the workspace; read_image the file if you need to inspect it.";
        host.steerSystem(
          `${label} job ${meta.id} finished: saved to \`${meta.resultPath ?? meta.outputRel}\`${dims}. ` + inspect,
        );
      } else {
        host.steerSystem(
          `${label} job ${meta.id} (${meta.promptExcerpt}) failed: ${meta.error ?? "unknown error"}. ` +
          "Tell the user and ask whether to retry — do not retry on your own.",
        );
      }
    }),
  );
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

/** Restore pending steers/follow-ups from the inbox sidecar after JSONL load. */
async function sessionLoadInbox(host: LifecycleHost): Promise<void> {
  try {
    const inbox = await loadSessionInbox(host.id);
    const reconciled = reconcileClaimedFollowUps(inbox, host.persisted);
    const steeringReconciled = reconcileClaimedSteering(inbox, host.persisted);
    // A restored steer belongs to a turn that died with the previous process.
    // Keeping it in the steering lane would let it bypass older next-turn input
    // inside the waking prompt; converge it to prepared follow-up input instead.
    const existingFollowUpIds = new Set(reconciled.followUps.map((item) => item.id));
    const restoredSteers = steeringReconciled.steering
      .filter((item) => !item.id || !existingFollowUpIds.has(item.id))
      .map((item) => ({
        id: item.id ?? `st_${randomUUID().slice(0, 8)}`,
        text: item.text,
        ...(item.images?.length ? { images: item.images } : {}),
        ...(item.savedFiles?.length ? { savedFiles: item.savedFiles } : {}),
        prepared: true as const,
        preparedText: item.text,
        ...(item.images?.length ? { preparedImages: item.images } : {}),
        queuedAt: Date.now(),
      }));
    host.steeringQueue = [];
    host.claimedSteering = steeringReconciled.claimedSteering;
    host.followUpQueue = [...restoredSteers, ...reconciled.followUps];
    host.claimedFollowUps = reconciled.claimedFollowUps;
    // Admission sequence restore: the counter must restart above every
    // restored seq, and items written before seq existed are backfilled in
    // their restored lane order so every ordering comparison has both sides.
    let maxSeq = 0;
    for (const item of [...host.followUpQueue, ...host.claimedFollowUps, ...host.claimedSteering]) {
      if (item.seq !== undefined && item.seq > maxSeq) maxSeq = item.seq;
    }
    host.ensureAdmissionSeqFloor(maxSeq);
    let backfilled = false;
    for (const item of [...host.followUpQueue, ...host.claimedFollowUps, ...host.claimedSteering]) {
      if (item.seq === undefined) {
        item.seq = host.nextAdmissionSeq();
        backfilled = true;
      }
    }
    if ((reconciled.changed || steeringReconciled.changed || restoredSteers.length > 0 || backfilled) && !host.readOnly) host.persistInbox();
    if (host.followUpQueue.length > 0) {
      emitFollowUp(host as never, "queued");
    }
  } catch {
    /* best-effort */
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
  host.cancel();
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