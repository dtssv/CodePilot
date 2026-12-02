// Session init/dispose and lifecycle-only helpers. Extracted from Session (move-only split).

import { randomUUID } from "node:crypto";
import {
  INTERRUPTED_RESULT,
  INTERRUPTED_SAFE_RESULT,
  NOT_STARTED_RESULT,
} from "../agent/agent-messages.js";
import { effectiveReplayPolicy } from "../tools/types.js";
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
import { StaticSkillStore, type SkillToolHandle } from "../tools/skill.js";
import { BackgroundSubagentRegistry } from "../tools/index.js";
import type { ArtifactStore } from "../tools/artifacts.js";
import type {
  CodepilotConfig,
  Event,
  FollowUpItem,
  InterruptedRunInfo,
  SessionOptions,
} from "../types.js";
import type { ResolvedSandbox } from "../sandbox/sandbox.js";
import type { PersistentShell } from "../sandbox/persistentShell.js";
import type { LspManager } from "../workspace/lsp.js";
import { ensureProjectState, projectStatePath } from "../workspace/projectState.js";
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
import { acquireSessionLock, type SessionLease } from "./sessionLock.js";
import { persistSessionCwd } from "./session-utils.js";
import type { BoundedSinkQueue } from "./sessionSink.js";
import { loadSessionInbox, reconcileClaimedFollowUps, reconcileClaimedSteering } from "./session-inbox.js";
import { emitFollowUp, type SteeringItem } from "./session-steer.js";
import { countResume } from "./session-claims.js";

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
};

function sessionRegisterBuiltins(host: LifecycleHost): void {
  registerSessionBuiltins(host as unknown as BuiltinHost);
}

async function sessionStartMcp(host: LifecycleHost): Promise<McpManager | null> {
  return startMcpImpl({
    config: host.config,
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
    setMcpNotificationCleanup: (unregister) => {
      host.mcpUnregisterNotification = unregister;
    },
  });
}

async function sessionSealOrphanedToolCalls(host: LifecycleHost): Promise<number> {
  const callNames = new Map<string, string>();
  const answered = new Set<string>();
  const started = new Set<string>();
  for (const e of host.events) {
    if (e.type === "tool_call") {
      if (!callNames.has(e.id)) callNames.set(e.id, e.name);
    } else if (e.type === "message" && e.role === "assistant") {
      for (const b of e.content) {
        if (b.type === "tool_use" && !callNames.has(b.id)) callNames.set(b.id, b.name);
      }
    } else if (e.type === "tool_result") {
      answered.add(e.toolCallId);
    } else if (e.type === "tool_started") {
      started.add(e.toolCallId);
    }
  }
  let sealed = 0;
  for (const [id, name] of callNames) {
    if (answered.has(id)) continue;
    let content = NOT_STARTED_RESULT;
    if (started.has(id)) {
      const def = host.toolRegistry.get(name);
      content =
        effectiveReplayPolicy(def) === "safe" ? INTERRUPTED_SAFE_RESULT : INTERRUPTED_RESULT;
    }
    const ev: Event = {
      type: "tool_result",
      toolCallId: id,
      name,
      content,
      isError: true,
    };
    host.events.push(ev);
    await sessionPersistEventImpl(host, ev).catch(() => undefined);
    sealed += 1;
  }
  return sealed;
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
    const sealedToolCalls = await sessionSealOrphanedToolCalls(host);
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
      sealedToolCalls,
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

async function sessionStartNetProxyIfConfigured(host: LifecycleHost): Promise<void> {
  const pol = host.sandbox.networkPolicy;
  if (pol.mode !== "proxy") return;
  try {
    const { startNetProxy } = await import("../workspace/netProxy.js");
    host.netProxy = await startNetProxy({
      allow: pol.allow,
      allowPorts: pol.allowPorts,
      denyLog: pol.denyLog,
    });
    const { detectSandboxBackend, proxyNetworkEnforcement } = await import("../sandbox/sandbox.js");
    host.sandbox = {
      ...host.sandbox,
      proxyUrl: `http://127.0.0.1:${host.netProxy.port}`,
      proxyEnforcement: proxyNetworkEnforcement(detectSandboxBackend()),
    };
  } catch (err) {
    process.stderr.write(
      `[session] network proxy failed to start: ${(err as Error).message}\n`,
    );
  }
}

export async function sessionInitAfterLease(host: LifecycleHost): Promise<void> {
  await ensureProjectState(host.cwd, { sessionId: host.id });
  await host.artifacts.init();
  await sessionStartNetProxyIfConfigured(host);
  sessionRegisterBuiltins(host);
  await host.loadFromDisk();
  await sessionLoadInbox(host);
  await sessionReconcileStaleStatus(host);
  await persistSessionCwd(host.id, host.cwd).catch(() => undefined);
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
  if (host.config.audit) {
    const dir = typeof host.config.audit === "object" ? host.config.audit.dir : undefined;
    const logger = new AuditLogger(host.id, { ...(dir ? { dir } : {}), redactPatterns: host.redactPatterns });
    host.listeners.add(logger.onEvent);
  }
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
  host.cancel();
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