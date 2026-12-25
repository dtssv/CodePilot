// Session teardown. Disposal is deliberately best-effort after the SessionEnd
// hook: a failing hook, runtime, sink, proxy, or MCP client must never prevent
// the writer lease and process-local resources from being released.

import { getTracer } from "@codepilot/telemetry/telemetry.js";
import type { LifecycleHost } from "./sessionLifecycleTypes.js";

export async function sessionDispose(host: LifecycleHost): Promise<void> {
  host.disposed = true;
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
  // Plugin runtimes hold workers/timers/listeners the registry drop alone
  // never releases — dispose is the contract end of the instance lifecycle
  // (rebind does the same for the outgoing instance mid-session).
  const outgoingRuntime = host.runtime as { dispose?: () => void | Promise<void> } | undefined;
  if (outgoingRuntime && typeof outgoingRuntime.dispose === "function") {
    await Promise.resolve(outgoingRuntime.dispose()).catch(() => undefined);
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
  if (host.browserManager) {
    const browserManager = host.browserManager;
    host.browserManager = null;
    void browserManager.close().catch(() => undefined);
  }
  if (host.netProxy) {
    const proxy = host.netProxy;
    host.netProxy = null;
    void proxy.close().catch(() => undefined);
  }
  if (host.pluginWatcher) {
    const watcher = host.pluginWatcher;
    host.pluginWatcher = null;
    void watcher.close().catch(() => undefined);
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
    const { releaseSharedMcp } = await import("@codepilot/mcp/mcp-pool.js");
    await releaseSharedMcp(mcp);
  }
  try {
    host.writerLease?.release();
  } catch {
    /* best-effort — a crashed-owner reclaim handles a leftover lock */
  }
  host.writerLease = null;
}
