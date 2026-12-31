import { existsSync } from "node:fs";
import { join } from "node:path";
import { killAllJobs } from "@codepilot/core";
import { detectWebRoot } from "../agentApp.js";
import { startServer } from "../server.js";
import { materializeEmbeddedWeb } from "../webEmbed.js";
import { startWebSocketServer } from "../ws.js";

export async function cmdServe(flags: Record<string, string | boolean>): Promise<number> {
  // --daemon is the shared-engine mode used by IDE plugins: WebSocket + lockfile,
  // no browser open, exit after last client + idle grace.
  if (flags.daemon === true) {
    flags = { ...flags, web: true, "no-open": true, daemon: true };
  }
  if (flags.web !== true) {
    const handle = await startServer();
    // Wait until stdin closes.
    await handle.peer.loopDone;
    await killAllJobs().catch(() => {});
    return 0;
  }
  return cmdServeWeb(flags);
}

/** Fixed default for `serve --web` so bookmarks / scripts stay stable. */
const DEFAULT_WEB_PORT = 18765;

interface ServeWebTarget {
  port: number;
  host: string | undefined;
  token: string | undefined;
  socketPath: string | undefined;
  noAuth: boolean;
  allowOrigin: string | boolean | undefined;
  webRoot: string | undefined;
  daemonMode: boolean;
}

async function resolveServeWebTarget(flags: Record<string, string | boolean>): Promise<{ target: ServeWebTarget } | { exitCode: number }> {
  const portFlag = flags.port;
  const port = typeof portFlag === "string" ? Number(portFlag) : DEFAULT_WEB_PORT;
  if (!Number.isInteger(port) || port < 0) {
    process.stderr.write(`invalid --port: ${String(portFlag)}\n`);
    return { exitCode: 2 };
  }
  const host = typeof flags.host === "string" ? flags.host : undefined;
  const token = typeof flags.token === "string" ? flags.token : undefined;
  // --socket <path> (or bare for the default): listen on a unix domain socket
  // instead of TCP. Mutually exclusive with explicit --port/--host — those
  // only mean something for a network bind.
  const socketFlag = flags.socket;
  let socketPath: string | undefined;
  if (socketFlag !== undefined && socketFlag !== false) {
    if (typeof portFlag === "string" || host !== undefined) {
      process.stderr.write("--socket cannot be combined with --port/--host — pick one transport\n");
      return { exitCode: 2 };
    }
    const { defaultDaemonSocketPath } = await import("../serveInfo.js");
    socketPath = socketFlag === true ? defaultDaemonSocketPath() : String(socketFlag);
    if (!socketPath.startsWith("/")) {
      process.stderr.write(`--socket: path must be absolute (got: ${socketPath})\n`);
      return { exitCode: 2 };
    }
    // Stale-socket hygiene: a crashed daemon leaves the file behind and the
    // bind would fail EADDRINUSE. Unlink only when no LIVE daemon claims it —
    // the serve.json pid check is the ownership evidence; unlinking a live
    // socket would sever every attached client.
    if (existsSync(socketPath)) {
      const { readLiveServeInfo } = await import("../serveInfo.js");
      const live = await readLiveServeInfo();
      if (live && live.socketPath === socketPath) {
        process.stderr.write(`[serve] a live CodePilot daemon (pid ${live.pid}) already holds ${socketPath} — attach instead of binding again\n`);
        return { exitCode: 1 };
      }
      const { unlinkSync } = await import("node:fs");
      unlinkSync(socketPath);
    }
  }
  const noAuth = flags["no-auth"] === true;
  const allowOrigin = flags["allow-origin"];
  // --web-root serves the built SPA (apps/web/dist) over plain HTTP on the
  // same port. "true" (bare --web-root) auto-detects apps/web/dist relative
  // to this package (installed layout: <pkg>/apps/web/dist next to
  // <pkg>/packages/protocol).
  const webRootFlag = flags["web-root"];
  let webRoot: string | undefined;
  if (webRootFlag === true) {
    // Prefer the SPA embedded in this binary; fall back to the filesystem
    // layout (source / npm) when nothing is embedded.
    webRoot = materializeEmbeddedWeb() ?? detectWebRoot("--web-root");
    if (!webRoot) return { exitCode: 2 };
  } else if (typeof webRootFlag === "string") {
    if (!existsSync(join(webRootFlag, "index.html"))) {
      process.stderr.write(`--web-root: no index.html at ${webRootFlag}\n`);
      return { exitCode: 2 };
    }
    webRoot = webRootFlag;
  }

  // Binding beyond loopback exposes an agent that can run shell commands, so
  // it has to be paired with a token. Refuse rather than warn.
  if (noAuth && host !== undefined && host !== "127.0.0.1" && host !== "localhost") {
    process.stderr.write(
      `refusing --no-auth with --host ${host}: that would let anyone who can reach this port run commands as you. Drop --no-auth, or bind loopback.\n`,
    );
    return { exitCode: 2 };
  }

  return {
    target: {
      port,
      host,
      token,
      socketPath,
      noAuth,
      allowOrigin,
      webRoot,
      daemonMode: flags.daemon === true,
    },
  };
}

export interface ServeWebOptions {
  /** Abort to request the same graceful shutdown as SIGINT/SIGTERM. */
  signal?: AbortSignal | undefined;
}

/**
 * `codepilot serve --web`: protocol over WebSocket for browser clients.
 * Prints the token-bearing URL to stdout and runs until interrupted.
 */
export async function cmdServeWeb(flags: Record<string, string | boolean>, opts?: ServeWebOptions): Promise<number> {
  const resolved = await resolveServeWebTarget(flags);
  if ("exitCode" in resolved) return resolved.exitCode;
  const { port, host, token, socketPath, noAuth, allowOrigin, webRoot, daemonMode } = resolved.target;

  /** After the last WebSocket client leaves, wait this long then exit (daemon only). */
  const idleOverride = Number(process.env.CODEPILOT_SERVE_IDLE_MS);
  const IDLE_GRACE_MS = Number.isFinite(idleOverride) && idleOverride > 0 ? idleOverride : 30_000;
  let shuttingDown = false;
  const shutdownController = new AbortController();
  const requestShutdown = (): void => {
    if (!shutdownController.signal.aborted) shutdownController.abort();
  };
  const onExternalAbort = (): void => requestShutdown();
  if (opts?.signal) {
    if (opts.signal.aborted) onExternalAbort();
    else opts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  // Idle-exit with scheduler keep-alive: when the last client disconnects we
  // normally shut the daemon down after a grace period. But if there are still
  // PENDING scheduled tasks (enabled, not paused, not expired), shutting down
  // would mean "installed but never runs" — so we keep the daemon alive and
  // re-check later instead. With no pending tasks the daemon idle-exits as usual.
  const idleShutdown = createIdleShutdownController(IDLE_GRACE_MS, () => shuttingDown, requestShutdown);

  // Identity recorded in each session's write-lease lock file so a second
  // process trying to open the same session can be redirected to attach to THIS
  // daemon as a subscriber. The url is filled in after the handle resolves (it
  // needs the bound port); the lock identity object is shared by reference with
  // the server options, which acceptConnection reads fresh per connection.
  const lockIdentity: {
    host?: string | undefined;
    url?: string | undefined;
    token?: string | undefined;
  } = {
    host: "daemon",
  };

  const started = await startServeWebSocketServer({
    lockIdentity,
    port,
    host,
    socketPath,
    token,
    noAuth,
    webRoot,
    allowOrigin,
    daemonMode,
    onConnection: ({ count }) => {
      process.stderr.write(`[serve] clients: ${count}\n`);
      if (!daemonMode) return;
      idleShutdown.clear();
      if (count === 0 && !shuttingDown) {
        idleShutdown.arm();
      }
    },
    requestShutdown: () => requestShutdown(),
  });
  if ("exitCode" in started) {
    opts?.signal?.removeEventListener("abort", onExternalAbort);
    return started.exitCode;
  }
  const { handle } = started;

  await announceServeStartup(handle, webRoot, flags, daemonMode, lockIdentity);

  // Advertise this server so `codepilot chat` / `codepilot-tui` / IDE plugins can
  // detect it and attach (follow the same sessions) instead of starting a second engine.
  const { reassert, clearServeInfo } = await publishServeInfo(handle, daemonMode);

  launchBootBackgroundTasks();

  // Idle / scheduled tasks: run when no live session is busy.
  const scheduler = await startServeScheduler();

  // Daemon: arm idle-exit immediately when no client is attached yet. Without
  // this, a freshly spawned daemon (install restart, desktop not open) never
  // sees a connect→disconnect edge and would run forever.
  if (daemonMode && handle.connectionCount() === 0 && !shuttingDown) {
    idleShutdown.arm();
  }

  await waitForServeShutdown({
    handle,
    scheduler,
    reassert,
    idleShutdown,
    clearServeInfo,
    signal: shutdownController.signal,
    beginShutdown: () => {
      if (shuttingDown) return false;
      shuttingDown = true;
      return true;
    },
  });
  opts?.signal?.removeEventListener("abort", onExternalAbort);
  await clearServeInfo();
  return 0;
}

function createIdleShutdownController(graceMs: number, isShuttingDown: () => boolean, requestShutdown: () => void): { arm: () => void; clear: () => void } {
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const clear = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const arm = (): void => {
    clear();
    idleTimer = setTimeout(() => {
      void (async () => {
        if (isShuttingDown()) return;
        let pending = false;
        try {
          const { hasPendingScheduledTasks } = await import("@codepilot/core");
          pending = await hasPendingScheduledTasks();
        } catch {
          /* fail-soft: if we can't read the store, don't block shutdown */
        }
        if (pending) {
          process.stderr.write(`[serve] no clients, but scheduled tasks pending — staying alive for the scheduler\n`);
          arm();
          return;
        }
        try {
          const { anyLiveSessionBusy } = await import("../server.js");
          if (anyLiveSessionBusy()) {
            process.stderr.write(`[serve] no clients, but a turn is still running — staying alive\n`);
            arm();
            return;
          }
        } catch {
          /* if busy state cannot be read, do not exit out from under a turn */
          arm();
          return;
        }
        process.stderr.write(`[serve] no clients for ${graceMs / 1000}s — shutting down daemon\n`);
        requestShutdown();
      })();
    }, graceMs);
    idleTimer.unref?.();
  };
  return { arm, clear };
}

async function startServeWebSocketServer(input: {
  lockIdentity: {
    host?: string | undefined;
    url?: string | undefined;
    token?: string | undefined;
  };
  port: number;
  host: string | undefined;
  socketPath: string | undefined;
  token: string | undefined;
  noAuth: boolean;
  webRoot: string | undefined;
  allowOrigin: string | boolean | undefined;
  daemonMode: boolean;
  onConnection: (info: { count: number }) => void;
  requestShutdown?: (() => void) | undefined;
}): Promise<{ handle: Awaited<ReturnType<typeof startWebSocketServer>> } | { exitCode: number }> {
  const { lockIdentity, port, host, socketPath, token, noAuth, webRoot, allowOrigin, daemonMode, onConnection, requestShutdown } = input;
  try {
    const handle = await startWebSocketServer({
      lockIdentity,
      port,
      host,
      resolveBrowserTunnel: async () => {
        try {
          const { loadConfig } = await import("@codepilot/core");
          const startupConfig = await loadConfig(process.cwd());
          return startupConfig.browser?.enabled === true && startupConfig.browser?.tunnel !== false;
        } catch {
          return false;
        }
      },
      ...(socketPath ? { socketPath } : {}),
      // In daemon mode, when bound beyond loopback (e.g. desktop LAN access
      // via --host 0.0.0.0), still advertise 127.0.0.1 in serve.json so the
      // loopback-only discovery guard (readLiveServeInfo) keeps working and
      // local clients attach over loopback. The LAN bind remains reachable for
      // phone remote control via the QR's LAN IP.
      advertiseHost: daemonMode && host !== undefined && host !== "127.0.0.1" && host !== "localhost" ? "127.0.0.1" : undefined,
      token,
      auth: noAuth ? "none" : "token",
      staticRoot: webRoot,
      allowedOrigins: typeof allowOrigin === "string" ? allowOrigin.split(",").map((s) => s.trim()) : undefined,
      onConnection,
      ...(requestShutdown ? { requestShutdown } : {}),
    });
    return { handle };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (port !== 0 && /EADDRINUSE|address already in use/i.test(msg)) {
      // Another CodePilot already holds the port — clients should attach via
      // ~/.codepilot/serve.json instead of starting a second bind.
      const { readLiveServeInfo } = await import("../serveInfo.js");
      const live = await readLiveServeInfo();
      if (live) {
        process.stderr.write(`[serve] port ${port} already in use by a live CodePilot at ${live.url} — attach to it instead of binding again\n`);
      } else {
        process.stderr.write(`[serve] port ${port} is already in use — stop the other process or pass --port N\n`);
      }
      return { exitCode: 2 };
    }
    throw err;
  }
}

function stripTokenQuery(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete("token");
    const out = parsed.toString();
    return out.endsWith("?") ? out.slice(0, -1) : out;
  } catch {
    return url.replace(/([?&])token=[^&]*&?/g, "").replace(/[?&]$/, "");
  }
}

async function announceServeStartup(
  handle: Awaited<ReturnType<typeof startWebSocketServer>>,
  webRoot: string | undefined,
  flags: Record<string, string | boolean>,
  daemonMode: boolean,
  lockIdentity: {
    host?: string | undefined;
    url?: string | undefined;
    token?: string | undefined;
  },
): Promise<void> {
  const pageUrl = webRoot ? (await import("../agentApp.js")).webPageUrl(handle.host, handle.port, handle.token) : undefined;

  // Now that the port is bound, record this daemon's attach url in the shared
  // lock-identity object so session lock files written from here carry a usable
  // redirect target. The bearer token is never written to lock files.
  lockIdentity.url = stripTokenQuery(handle.url);

  process.stdout.write(`${handle.url}\n`);
  process.stderr.write(
    `[serve] CodePilot protocol on ws://${handle.host}:${handle.port}` +
      (daemonMode ? " (daemon)\n" : "\n") +
      (pageUrl ? `[serve] web UI: ${pageUrl.replace(/([?&]token=)[^&]*/g, "$1…")}\n` : "") +
      (handle.token ? `[serve] token: ${handle.token}\n` : `[serve] AUTH DISABLED — anything that can reach this port can run commands\n`),
  );

  if (pageUrl && flags["no-open"] !== true) {
    const { openBrowser } = await import("../agentApp.js");
    openBrowser(pageUrl);
    process.stderr.write(`[serve] opened browser\n`);
  }
}

async function publishServeInfo(
  handle: Awaited<ReturnType<typeof startWebSocketServer>>,
  daemonMode: boolean,
): Promise<{
  reassert: ReturnType<typeof setInterval> | null;
  clearServeInfo: () => Promise<void>;
}> {
  const { writeServeInfo, clearServeInfo } = await import("../serveInfo.js");
  let version: string | undefined;
  try {
    const { createRequire } = await import("node:module");
    const req = createRequire(import.meta.url);
    version = (req("../package.json") as { version?: string | undefined }).version;
  } catch {
    /* optional */
  }
  const { BUILD_TIME, BUILD_SHA } = await import("../buildInfo.js");
  // A Windows process-identity probe shells out to PowerShell, whose cold
  // start can block daemon discovery for several seconds. The daemon's own
  // executable path is already known in-process; record that synchronously and
  // leave the OS start-stamp probe to the rare explicit stop/replace path.
  let self: { started?: string | undefined; executable?: string | undefined } | null;
  if (process.platform === "win32") {
    self = { executable: process.execPath };
  } else {
    const { readProcessIdentity } = await import("../processIdentity.js");
    self = readProcessIdentity(process.pid);
  }
  const startedAt = new Date().toISOString();
  const baseServeInfo = {
    url: handle.url,
    token: handle.token ?? "",
    pid: process.pid,
    host: handle.host,
    port: handle.port,
    ...(handle.socketPath ? { socketPath: handle.socketPath } : {}),
    startedAt,
    ...(self?.started ? { procStart: self.started } : {}),
    ...(self?.executable ? { executable: self.executable } : {}),
    version,
    // Always advertise — even 0 (dev build) — so clients can distinguish a
    // dev daemon (never auto-replaced) from a legacy one (no field at all).
    buildTime: BUILD_TIME,
    buildSha: BUILD_SHA,
  };
  await writeServeInfo({ ...baseServeInfo, heartbeatAt: Date.now() });
  // Re-assert the discovery file while the daemon lives. A racing reader that
  // momentarily saw a stale pid can delete serve.json (readLiveServeInfo cleans
  // up dead-pid files); without this, a live daemon would stay undiscoverable
  // and hold its port with no way for clients to learn its token. Cheap, so
  // keep it frequent; unref so it never keeps the process alive on its own.
  const reassert = daemonMode
    ? setInterval(() => {
        void writeServeInfo({ ...baseServeInfo, heartbeatAt: Date.now() });
      }, 5_000)
    : null;
  reassert?.unref?.();
  return { reassert, clearServeInfo };
}

function launchBootBackgroundTasks(): void {
  // Boot-time crash recovery: seal sessions left in-flight by a crashed daemon
  // to clean idle (side-effect-safe results for orphaned tool calls + recovery
  // hint). Seal-and-idle by default — re-entering the loop unattended is
  // strictly opt-in (sessions.resumeOnRestart) and even then only for sessions
  // whose crash-time permission posture never waits on a human; anything else
  // stays sealed for a manual Continue. Fail-soft and background so it never
  // delays startup.
  void (async () => {
    try {
      const { loadConfig, recoverSuspendedSessions, listActiveGoalSessions, readSessionEventsWithFork, createSession } = await import("@codepilot/core");
      const { autoResumeOnSealed } = await import("../server/autoResumeSweep.js");
      const cfg = await loadConfig(process.cwd()).catch(() => undefined);
      if (cfg?.sessions?.reconcileOnBoot !== false) {
        try {
          const autoResume = cfg?.sessions?.resumeOnRestart === true;
          const summary = await recoverSuspendedSessions({
            config: cfg,
            // opt-out: no callback at all — sessions seal to idle and wait for a manual Continue.
            ...(autoResume ? { onSealed: autoResumeOnSealed() } : {}),
          });
          if (summary.sealed > 0) {
            process.stderr.write(
              `[serve] reconcile: sealed ${summary.sealed} interrupted session(s)` +
                ` (scanned ${summary.scanned}, skipped ${summary.skipped}): ` +
                `${summary.recovered.map((r) => r.id).join(", ")}\n`,
            );
          }
        } catch {
          /* fail-soft: a suspended-session reconcile error must not skip goal recovery */
        }
      }
      // Goal-loop restart recovery: unfinished goals resume under their
      // original goalId/round/stall counters, or are explicitly sealed as
      // terminated when they cannot be resumed.
      try {
        const { recoverUnfinishedGoalsOnBoot, recordPendingGoal } = await import("../server/liveSessions.js");
        const goals = await recoverUnfinishedGoalsOnBoot({
          listSessions: async () => await listActiveGoalSessions(),
          readEvents: async (id) => await readSessionEventsWithFork(id),
          loadSession: async (candidate) => {
            const cwd = candidate.cwd && candidate.cwd !== "(unknown)" ? candidate.cwd : process.cwd();
            const sessionConfig = await loadConfig(cwd).catch(() => undefined);
            return await createSession({
              cwd,
              ...(sessionConfig ? { config: sessionConfig } : {}),
              sessionId: candidate.id,
              onGoalRequest: (req) => recordPendingGoal(undefined, candidate.id, req),
            });
          },
          log: (line) => process.stderr.write(`[serve] goal-recovery: ${line}\n`),
        });
        if (goals.resumed.length > 0 || goals.terminated.length > 0) {
          process.stderr.write(
            `[serve] goal-recovery: resumed ${goals.resumed.length}, terminated ${goals.terminated.length}` + ` (skipped ${goals.skipped.length})\n`,
          );
        }
      } catch {
        /* fail-soft: goal recovery is best-effort, never blocks the daemon */
      }
    } catch {
      /* fail-soft: recovery is best-effort, never blocks the daemon */
    }
  })();

  // Boot-time housekeeping: delete non-pinned sessions older than
  // sessions.retentionDays and cold-compress long-inactive ones to .jsonl.br.
  // Fail-soft, background, run once.
  void (async () => {
    try {
      const { loadConfig, sweepSessionRetention, compressColdSessions } = await import("@codepilot/core");
      const cfg = await loadConfig(process.cwd()).catch(() => undefined);
      const retention = await sweepSessionRetention({ config: cfg });
      if (retention.deleted.length > 0) {
        process.stderr.write(`[serve] retention: deleted ${retention.deleted.length} old session(s)\n`);
      }
      const cold = await compressColdSessions({ config: cfg });
      if (cold.compressed.length > 0) {
        process.stderr.write(`[serve] cold-store: compressed ${cold.compressed.length} inactive session(s)\n`);
      }
    } catch {
      /* fail-soft: housekeeping is best-effort, never blocks the daemon */
    }
  })();

  // Recurring artifact housekeeping: boot sweep now, then re-sweep on the
  // configured cadence. Sequential self-scheduling (never overlapping), and
  // every failure only delays the next run.
  void (async () => {
    const { loadConfig, sweepArtifactStores, artifactSweepIntervalMs } = await import("@codepilot/core");
    const run = async () => {
      try {
        const cfg = await loadConfig(process.cwd()).catch(() => undefined);
        const r = await sweepArtifactStores({ config: cfg });
        if (r.removed > 0 || r.truncated || r.errors > 0) {
          process.stderr.write(
            `[serve] artifact sweep: removed ${r.removed} orphan artifact(s), ` +
              `reclaimed ${r.bytesReclaimed} bytes across ${r.projectsScanned} project(s)` +
              `${r.truncated ? " (truncated, continues next sweep)" : ""}` +
              `${r.errors ? `, ${r.errors} project error(s)` : ""}\n`,
          );
        }
        return cfg;
      } catch {
        return undefined;
      }
    };
    const loop = async (): Promise<void> => {
      const cfg = await run();
      const timer = setTimeout(() => void loop(), artifactSweepIntervalMs(cfg));
      if (typeof timer.unref === "function") timer.unref();
    };
    void loop();
  })();
}

async function startServeScheduler() {
  const { startSchedulerWatcher, createSession, runScheduledShellCommand } = await import("@codepilot/core");
  const { anyLiveSessionBusy, deliverScheduledFollowup } = await import("../server.js");
  let idleSince = Date.now();
  const scheduler = startSchedulerWatcher({
    isIdle: () => {
      const busy = anyLiveSessionBusy();
      if (busy) idleSince = Date.now();
      return !busy;
    },
    idleForMs: () => (anyLiveSessionBusy() ? 0 : Date.now() - idleSince),
    run: async (task) => {
      // Shell automations need no agent session. Execution still uses the
      // approved definition MAC, OS sandbox and a minimal non-secret env.
      if (task.shellCommand) return runScheduledShellCommand(task);
      // Follow-up delivery: post the prompt into an existing session instead of
      // opening a fresh one, so results land in a conversation the user has.
      if (task.delivery && task.delivery !== "new_session") {
        return deliverScheduledFollowup(task.delivery.sessionId, task.prompt, async (id) => {
          try {
            const session = await createSession({
              cwd: task.cwd,
              sessionId: id,
            });
            return { session, dispose: () => session.lifecycle.dispose() };
          } catch {
            return null;
          }
        });
      }
      try {
        const agentMode = task.agentMode ?? "agent";
        const session = await createSession({
          cwd: task.cwd,
          model: task.model,
          agentMode,
          config: {
            permissionMode: "ask",
            agentMode,
            ...(task.model ? { model: task.model } : {}),
          },
        });
        try {
          if (task.model) {
            await session.models.setModel(task.model, task.providerId).catch(() => undefined);
          }
          await session.turns.prompt(task.prompt);
          // Wait until the turn finishes (idle again) or timeout.
          const deadline = Date.now() + 30 * 60 * 1000;
          while (session.turns.isBusy() && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 500));
          }
          // The final assistant text is the run's report — a later inspection
          // (or a follow-up prompt in the same conversation) can read what the
          // automation concluded without replaying the whole transcript.
          let output: string | undefined;
          try {
            const events = session.history.getEvents() as Array<{
              type: string;
              role?: string | undefined;
              content?: Array<{ type: string; text?: string | undefined }> | undefined;
            }>;
            for (let i = events.length - 1; i >= 0; i--) {
              const ev = events[i]!;
              if (ev.type === "message" && ev.role === "assistant") {
                const text = (ev.content ?? [])
                  .filter((b) => b.type === "text")
                  .map((b) => b.text ?? "")
                  .join(" ")
                  .trim();
                if (text) {
                  output = text.slice(-2000);
                  break;
                }
              }
            }
          } catch {
            /* output capture is best-effort — never fail the run over it */
          }
          return { ok: true, ...(output ? { output } : {}) };
        } finally {
          await session.lifecycle.dispose().catch(() => {});
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  });
  process.stderr.write(`[serve] scheduler watching idle/scheduled tasks\n`);
  return scheduler;
}

async function waitForServeShutdown(input: {
  handle: Awaited<ReturnType<typeof startWebSocketServer>>;
  scheduler: Awaited<ReturnType<typeof startServeScheduler>>;
  reassert: ReturnType<typeof setInterval> | null;
  idleShutdown: { clear: () => void };
  clearServeInfo: () => Promise<void>;
  signal: AbortSignal;
  beginShutdown: () => boolean;
}): Promise<void> {
  const { handle, scheduler, reassert, idleShutdown, clearServeInfo, signal, beginShutdown } = input;
  await new Promise<void>((resolve) => {
    const finishStop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      signal.removeEventListener("abort", stop);
      scheduler.stop();
      if (reassert) clearInterval(reassert);
      idleShutdown.clear();
      // Tear the server down FIRST, then drop the discovery file. Clearing
      // serve.json before close lets a hung socket (http.close never resolving)
      // strand a process that still holds the port but is no longer
      // discoverable — an undiscoverable zombie. A short cap on close ensures
      // we proceed even if a socket refuses to drain.
      const closed = Promise.race([
        handle.close().catch(() => {}),
        new Promise<void>((r) => {
          setTimeout(r, 3_000).unref?.();
        }),
      ]);
      void closed.finally(() => {
        void clearServeInfo().finally(() => resolve());
      });
    };
    const stop = (): void => {
      if (!beginShutdown()) return;
      void (async () => {
        try {
          const { anyLiveSessionBusy } = await import("../server.js");
          while (anyLiveSessionBusy()) {
            await new Promise((r) => setTimeout(r, 200));
          }
        } catch {
          /* proceed: a failed busy check must not wedge shutdown forever */
        }
        finishStop();
      })();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}
