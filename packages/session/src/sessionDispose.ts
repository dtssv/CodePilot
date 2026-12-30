// Session teardown. Disposal is deliberately best-effort after the SessionEnd
// hook: a failing hook, runtime, sink, proxy, or MCP client must never prevent
// the writer lease and process-local resources from being released.

import { getTracer } from "@codepilot/telemetry/telemetry.js";
import { killJobsOwnedBy } from "@codepilot/tools/bashJobs.js";
import { killPersistentShellsForSession } from "@codepilot/tools/bashPersistent.js";
import type { LifecycleHost } from "./sessionLifecycleTypes.js";
import { closeSkillWatch } from "./skillWatchBind.js";
import { clearPathTriggeredSkills } from "./skillPathTrigger.js";

export async function sessionDispose(host: LifecycleHost): Promise<void> {
  host.setDisposed(true);
  await host.machineryReady.catch(() => undefined);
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
  host.inbox.clearMemoryQueues();
  host.backgroundSubagents.interruptAll();
  host.subagentAdmission?.cancelAll();
  killPersistentShellsForSession(host.id);
  await killJobsOwnedBy(host.cwd, host.id).catch(() => undefined);
  await getTracer()
    .flush()
    .catch(() => undefined);
  if (host.eventSink) {
    const sink = host.eventSink;
    host.setEventSink(undefined);
    await sink.close().catch(() => undefined);
  }
  // Plugin runtimes hold workers/timers/listeners the registry drop alone
  // never releases — dispose is the contract end of the instance lifecycle
  // (rebind does the same for the outgoing instance mid-session).
  const outgoingRuntime = host.runtime as { dispose?: (() => void | Promise<void>) | undefined } | undefined;
  if (outgoingRuntime && typeof outgoingRuntime.dispose === "function") {
    await Promise.resolve(outgoingRuntime.dispose()).catch(() => undefined);
  }
  host.cancelCacheWarm();
  host.cancelPrecompact();
  (host as { clearMediaLimits?: () => void }).clearMediaLimits?.();
  host.lifecycle.cancel();
  // Shadow-git maintenance starts in the background when the tracker opens;
  // wait for it so disposal never outlives a git process holding project state.
  await host.undoState
    .tracker()
    ?.flush()
    .catch(() => undefined);
  if (host.auditLogger) {
    const logger = host.auditLogger;
    host.setAuditLogger(null);
    await logger.flushWrites().catch(() => undefined);
  }
  host.clearListeners();
  for (const off of host.jobListeners) {
    try {
      off();
    } catch {
      /* ignore */
    }
  }
  host.clearJobListeners();
  if (host.lspManager) {
    const mgr = host.lspManager;
    host.setLspManager(null);
    await mgr.stopAll().catch(() => undefined);
  }
  if (host.browserManager) {
    const browserManager = host.browserManager;
    host.setBrowserManager(null);
    void browserManager.close().catch(() => undefined);
  }
  if (host.netProxy) {
    const proxy = host.netProxy;
    host.setNetProxy(null);
    void proxy.close().catch(() => undefined);
  }
  if (host.pluginState.watcher()) {
    const watcher = host.pluginState.watcher()!;
    host.pluginState.setWatcher(null);
    void watcher.close().catch(() => undefined);
  }
  closeSkillWatch(host);
  clearPathTriggeredSkills(host.id);
  const mcp = host.mcp;
  host.setMcp(null);
  host.setMcpReady(Promise.resolve(null));
  host.mcpUnregisterRequestHandler?.();
  host.setMcpUnregisterRequestHandler(null);
  host.setMcpRequestHandler(null);
  host.mcpUnregisterToolsChanged?.();
  host.setMcpUnregisterToolsChanged(null);
  host.mcpUnregisterNotification?.();
  host.setMcpUnregisterNotification(null);
  if (mcp) {
    const { releaseSharedMcp } = await import("@codepilot/mcp/mcpPool.js");
    await releaseSharedMcp(mcp);
  }
  try {
    host.writerLease?.release();
  } catch {
    /* best-effort — a crashed-owner reclaim handles a leftover lock */
  }
  host.setWriterLease(null);
}
