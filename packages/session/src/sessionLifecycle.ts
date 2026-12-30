// Session initialization and lifecycle-only helpers.

import { adoptDetachedOnInit } from "./sessionAdoption.js";
import { discoverCustomAgents, type CustomAgent } from "@codepilot/skills/customAgents.js";
import { discoverSkills } from "@codepilot/skills/skills.js";
import { AuditLogger } from "@codepilot/telemetry/audit.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import { StaticSkillStore } from "@codepilot/tools/skill.js";
import type { Event } from "@codepilot/contracts/events.js";
import { ensureProjectState, projectStatePath } from "@codepilot/platform/projectState.js";
import { readGitBranch } from "@codepilot/session-store/eventMeta.js";
import { activateBrowserTools, browserControlInvokedInEvents, registerSessionBuiltins } from "./sessionBuiltins.js";
import { ensureSessionFormatHeader, sessionPersistEvent as sessionPersistEventImpl } from "@codepilot/session-store/append.js";
import { startMcp as startMcpImpl, formatInboundNotification } from "./mcp/sessionBind.js";
export {
  sessionReload as sessionReloadImpl,
  type ReloadHost,
  type ReloadReport,
} from "./sessionReload.js";
import { acquireSessionLock } from "@codepilot/session-store/sessionLock.js";
import { persistSessionCwd } from "./sessionUtils.js";
import { restoreInboxState } from "./sessionInbox.js";
export type { CancelHost } from "./sessionCancel.js";
import { wireJobCompletionNoticeRecovery } from "./sessionJobCompletions.js";
export {
  sessionCancelImpl,
  sessionWaitUntilIdleImpl,
} from "./sessionCancel.js";
import { sessionStartNetProxyIfConfigured } from "@codepilot/workspace/sessionNetProxy.js";
import type { LifecycleHost } from "./sessionLifecycleTypes.js";
import { sessionReconcileBackgroundSubagents, sessionReconcileStaleStatus } from "./sessionInterruptedRecovery.js";
export { sessionDispose } from "./sessionDispose.js";

/** Start the egress proxy the current policy asks for, recording what it refuses. */
export async function startSessionNetProxy(host: LifecycleHost): Promise<void> {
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
    host.appendEvent(ev);
    void sessionPersistEventImpl(host, ev).catch(() => undefined);
    host.notify(ev);
  });
}

function sessionRegisterBuiltins(host: LifecycleHost): void {
  registerSessionBuiltins(host as LifecycleHost & import("./sessionBuiltins.js").BuiltinHost);
}

/** MCP boot adapter — exported for the reload path's late boot, which passes
 * the freshly re-read config so servers added mid-session actually start. */
export async function sessionStartMcp(host: LifecycleHost, configOverride?: LifecycleHost["config"]): Promise<McpManager | null> {
  return startMcpImpl({
    config: configOverride ?? host.config,
    cwd: host.cwd,
    mcpTrustFile: projectStatePath(host.cwd, "mcp-trust.json"),
    onMcpOpenAuthUrl: host.onMcpOpenAuthUrl,
    onMcpServerRequest: host.onMcpServerRequest,
    onAskUser: host.onAskUser,
    withToolRegistry: (fn) => fn(host.toolRegistry),
    setMcpRequestHandlerCleanup: (unregister) => {
      host.setMcpUnregisterRequestHandler(unregister);
    },
    setMcpRequestHandler: (handler) => {
      host.setMcpRequestHandler(handler);
    },
    setMcpToolsChangedCleanup: (unregister) => {
      host.setMcpUnregisterToolsChanged(unregister);
    },
    onMcpInboundNotification: (server, method, params) => {
      host.steerSystem(formatInboundNotification(server, method, params));
    },
    onMcpToolDrift: (_server, notice) => {
      host.steerSystem(notice);
    },
    setMcpNotificationCleanup: (unregister) => {
      host.setMcpUnregisterNotification(unregister);
    },
  });
}

function sessionEnsureAuditLogger(host: LifecycleHost): void {
  if (!host.config.audit || host.auditLogger) return;
  const dir = typeof host.config.audit === "object" ? host.config.audit.dir : undefined;
  const logger = new AuditLogger(host.id, {
    ...(dir ? { dir } : {}),
    redactPatterns: host.redactPatterns,
  });
  host.setAuditLogger(logger);
  host.addListener(logger.onEvent);
}

function lcTimer(): (phase: string) => void {
  const enabled = process.env.CODEPILOT_SESSION_TIMING === "1";
  let last = performance.now();
  const t0 = last;
  const marks: string[] = [];
  return (phase: string) => {
    if (!enabled) return;
    const now = performance.now();
    marks.push(`${phase}=${(now - last).toFixed(0)}`);
    last = now;
    if (phase === "lc-done") {
      process.stderr.write(`[lc-timing] total=${(now - t0).toFixed(0)}ms ${marks.join(" ")}
`);
    }
  };
}

async function sessionInitAfterLease(host: LifecycleHost): Promise<void> {
  const mark = lcTimer();
  await ensureProjectState(host.cwd, { sessionId: host.id });
  mark("project-state");
  // Both create independent session-scoped storage/network state.
  await Promise.all([host.artifacts.init(), startSessionNetProxy(host)]);
  mark("artifacts+netproxy");
  sessionRegisterBuiltins(host);
  // A fresh fork must persist its parent reference before the first load:
  // fork-prefix composition is discovered from the format header on disk,
  // not only from the constructor option. Without the header the child opens
  // empty and silently drops its inherited transcript.
  if (!host.readOnly && host.forkedFrom) {
    await ensureSessionFormatHeader(host);
  }
  await host.loadFromDisk();
  if (browserControlInvokedInEvents(host.events)) activateBrowserTools(host);
  mark("load-from-disk");
  await restoreInboxState(host);
  sessionEnsureAuditLogger(host);
  await sessionReconcileStaleStatus(host);
  mark("reconcile-stale");
  await sessionReconcileBackgroundSubagents(host);
  mark("reconcile-bg");
  // Fresh drafts skip the sidecar: with lazy materialization the file does
  // not exist yet, and a never-prompted session must leave no on-disk trace.
  // The sidecar is written when the first substantive event materializes the
  // session (see sessionPersistEvent).
  if ((host.persisted?.length ?? 0) > 0) {
    await persistSessionCwd(host.id, host.cwd).catch(() => undefined);
  }
  host.setGitBranchCache(readGitBranch(host.cwd));
  host.setMcpReady(
    sessionStartMcp(host)
      .then(async (mcp) => {
        if (host.disposed) {
          host.mcpUnregisterRequestHandler?.();
          host.setMcpUnregisterRequestHandler(null);
          host.setMcpRequestHandler(null);
          host.mcpUnregisterToolsChanged?.();
          host.setMcpUnregisterToolsChanged(null);
          host.mcpUnregisterNotification?.();
          host.setMcpUnregisterNotification(null);
          const { releaseSharedMcp } = await import("@codepilot/mcp/mcpPool.js");
          await releaseSharedMcp(mcp);
          return null;
        }
        host.setMcp(mcp);
        // The prompt rebuild exists to pick up MCP-contributed tools and
        // instructions — with zero live servers nothing about the prompt
        // changes, and a full rebuild is a second assembly fee paid for nothing
        // (system-prompt construction is the most expensive init phase).
        if (mcp && mcp.liveServerNames().length > 0) {
          await host.rebuildSystemPrompt().catch(() => undefined);
        }
        return mcp;
      })
      .catch((err) => {
        process.stderr.write(`[session] MCP background start failed: ${(err as Error).message}\n`);
        return null;
      }),
  );
  const assemble = async (): Promise<void> => {
    const skillsCfg = host.config.skills;
    const configuredDirs = (skillsCfg?.dirs ?? []).filter((d): d is string => typeof d === "string" && d.trim().length > 0);
    // These three filesystem/config scans are independent; overlap their I/O
    // instead of paying the sum of their latencies on session startup.
    const skillsPromise =
      skillsCfg?.enabled === false
        ? Promise.resolve([] as Awaited<ReturnType<typeof discoverSkills>>)
        : discoverSkills(host.cwd, {
            extraDirs: [...host.pluginSkillDirs, ...configuredDirs],
            ...(skillsCfg?.disabled ? { disabledNames: skillsCfg.disabled } : {}),
          }).catch(() => []);
    const [agents, skills] = await Promise.all([
      discoverCustomAgents(host.cwd, {
        extraDirs: [...host.pluginAgentDirs],
      }).catch(() => new Map<string, CustomAgent>()),
      skillsPromise,
      host.hooks.loadTrustedHashes().then(() => undefined),
    ]);
    host.setCustomAgents(agents);
    host.setDiscoveredSkills(skills);
    mark("assemble-scans");
    host.skillToolHandle?.setStore(new StaticSkillStore([...host.discoveredSkills]));
    await host.rebuildSystemPrompt();
    mark("system-prompt");
    const resumed = host.events.length > 0;
    if (host.hooks.hasHooks("Setup")) {
      await host.hooks.runSetup({ resumed, sessionId: host.id }).catch(() => undefined);
    }
    const source = resumed ? "resume" : "startup";
    await host.hooks.runSessionStart(source).catch(() => undefined);
    await wireJobCompletionNoticeRecovery(host);
    mark("job-recovery");
    sessionEnsureAuditLogger(host);
    mark("lc-done");
  };
  if (host.deferMachinery) {
    // History is already in memory, so resume can paint. Prompt/reload wait
    // on machineryReady before they need skills, hooks, or the system prompt.
    host.setMachineryReady(
      assemble().catch((err) => {
        process.stderr.write(`[session] machinery failed: ${(err as Error).message}\n`);
        throw err;
      }),
    );
    void host.machineryReady.catch(() => undefined);
    return;
  }
  host.setMachineryReady(assemble());
  await host.machineryReady;
}

export async function sessionInit(host: LifecycleHost): Promise<void> {
  if (!host.readOnly) {
    host.setWriterLease(
      acquireSessionLock(host.id, {
        ...(host.lockIdentity?.host ? { host: host.lockIdentity.host } : {}),
        ...(host.lockIdentity?.url ? { url: host.lockIdentity.url } : {}),
        ...(host.lockIdentity?.token ? { token: host.lockIdentity.token } : {}),
      }),
    );
  }
  try {
    await sessionInitAfterLease(host);
    const afterMachinery = (): void => {
      if (host.disposed) return;
      void adoptDetachedOnInit(host);
      // Opt-in auto-Continue after crash recovery (default off). Respects the
      // restart-limit crash-loop guard; manual resumeInterrupted() still works.
      if (host.config.resumeInterruptedTurns === true && host.lifecycle.canResumeInterrupted() && host.interruptedRecovery?.restartLimited !== true) {
        void host.lifecycle.resumeInterrupted().catch((err) => {
          process.stderr.write(`[session] resumeInterrupted auto-continue failed: ${(err as Error).message}\n`);
        });
      }
    };
    if (host.deferMachinery) {
      void host.machineryReady.then(afterMachinery, afterMachinery);
    } else {
      afterMachinery();
    }
  } catch (err) {
    try {
      host.writerLease?.release();
    } catch {
      /* reclaim handles a leftover lock */
    }
    host.setWriterLease(null);
    throw err;
  }
}
