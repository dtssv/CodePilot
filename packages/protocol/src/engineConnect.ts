/**
 * Discover a live shared daemon (`~/.codepilot/serve.json` / `server.json`) or
 * spawn one and wait until it advertises itself, so multiple clients (VS Code /
 * IDEA / TUI) share one local protocol server.
 */

import type { ChildProcess, SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { WebSocket } from "ws";
import { spawnOrphanDaemon } from "./orphanDaemon.js";
import { stopRecordedDaemon } from "./processIdentity.js";
import {
  clearServeInfo,
  installedDaemonBinaryPath,
  isDaemonBinaryStale,
  readLiveServeInfo,
  type ServeInfo,
  serveInfoWsUrl,
  shouldReplaceDaemonByBuildTime,
} from "./serveInfo.js";

export {
  buildOrphanLaunch,
  type OrphanSpawnOptions,
  shellQuoteUnix,
  shellQuoteWin,
  spawnOrphanDaemon,
} from "./orphanDaemon.js";
export { stopRecordedDaemon } from "./processIdentity.js";
export { readLiveServeInfo, type ServeInfo, serveInfoWsUrl };

export type Spawner = (command: string, args: readonly string[], options?: SpawnOptions) => ChildProcess;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Ask a live daemon to shut down gracefully through its authenticated RPC.
 * Returns false when the endpoint is unreachable or does not implement the
 * shutdown hook, so callers can fall back to signalling the recorded process. */
export async function stopDaemonGracefully(info: ServeInfo): Promise<boolean> {
  if (!/^wss?:\/\//.test(info.url) && !info.url.startsWith("ws+unix://")) return false;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let ws: WebSocket | undefined;
    const timer = setTimeout(() => finish(false), 4_000);
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    try {
      ws = new WebSocket(serveInfoWsUrl(info), { handshakeTimeout: 2_000 });
    } catch {
      finish(false);
      return;
    }
    ws.on("open", () => {
      try {
        ws?.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon/shutdown", params: {} }));
      } catch {
        finish(false);
      }
    });
    ws.on("message", (data: unknown) => {
      try {
        const msg = JSON.parse(String(data)) as { id?: number; result?: { ok?: boolean }; error?: unknown };
        if (msg.id === 1) finish(msg.result?.ok === true);
      } catch {
        /* wait for the matching response */
      }
    });
    ws.on("error", () => finish(false));
    ws.on("close", () => finish(false));
  });
}

/** The `--port N` value in a serve arg list, if present. */
function portFromArgs(args: readonly string[]): number | null {
  const i = args.indexOf("--port");
  if (i >= 0 && i + 1 < args.length) {
    const p = Number(args[i + 1]);
    if (Number.isInteger(p) && p > 0) return p;
  }
  return null;
}

/** Whether something is accepting TCP connections on loopback:port. */
function portInUse(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host });
    const done = (inUse: boolean): void => {
      socket.destroy();
      resolve(inUse);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

/** Poll until a live serve lockfile appears, or timeout. */
export async function waitForLiveServeInfo(timeoutMs = 15_000, intervalMs = 100): Promise<ServeInfo | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await readLiveServeInfo();
    if (info) return info;
    await sleep(intervalMs);
  }
  return readLiveServeInfo();
}

export interface DiscoverOrSpawnOptions {
  /** Executable (e.g. `node` or `codepilot`). */
  command: string;
  /** Args that start a daemon, typically `["serve", "--daemon"]` or `[cli.cjs, "serve", "--daemon"]`. */
  args: readonly string[];
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  /** How long to wait for serve.json after spawn. Default 15s. */
  waitMs?: number | undefined;
  spawner?: Spawner | undefined;
  /**
   * Daemon-binary candidates for freshness voting. When omitted, the list is
   * the caller's own launch plus the installed CLI (`~/.codepilot/bin/codepilot`,
   * deduped). Pass an explicit one-entry list to pin a specific binary (e.g. a
   * user-configured path) and opt out of substitution. The serve args are the
   * caller's `args` minus anything before the `serve` token; only the binary
   * invocation prefix differs per candidate.
   */
  candidates?: readonly DaemonCandidate[] | undefined;
  /** Build time of the caller itself when it is provably the same executable
   * as the first candidate (e.g. a unified Bun binary self-execing to serve),
   * avoiding a `--build-info` subprocess just to read its own embedded value. */
  callerBuildTime?: number | undefined;
}

/** One binary that could host the shared daemon. */
export interface DaemonCandidate {
  /** Executable — a packaged binary path, or the node runtime for script launches. */
  command: string;
  /** Args before the subcommand — e.g. `["/path/codepilot-cli.cjs"]` for a node+script
   * launch, `[]` for a self-contained binary. */
  prefixArgs: readonly string[];
  /** Human-readable label for diagnostics. */
  label?: string | undefined;
  /** Already-known probe result; skips the build-info subprocess. */
  buildTime?: number | undefined;
}

/**
 * Split daemon launch args at the `serve` token: everything before it is the
 * binary invocation prefix (e.g. the script path for `node cli.cjs serve …`),
 * the token and everything after it are the serve arguments shared by every
 * candidate binary.
 */
export function splitDaemonArgs(args: readonly string[]): {
  prefixArgs: string[];
  serveArgs: string[];
} {
  const idx = args.indexOf("serve");
  if (idx < 0) return { prefixArgs: [], serveArgs: [...args] };
  return { prefixArgs: args.slice(0, idx), serveArgs: args.slice(idx) };
}

/** Parse a `--build-info` payload line out of probe stdout. Returns the
 * buildTime (0 = dev build) or null when no valid payload is present. */
export function parseBuildInfoProbe(stdout: string): number | null {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.includes("buildTime")) continue;
    try {
      const parsed = JSON.parse(trimmed) as { buildTime?: unknown | undefined };
      if (typeof parsed.buildTime === "number" && Number.isFinite(parsed.buildTime)) {
        return parsed.buildTime;
      }
    } catch {
      /* try next line */
    }
  }
  return null;
}

/** In-process probe cache: probing executes the candidate binary, which costs
 * up to a few hundred milliseconds (or the full timeout for a legacy binary
 * that mistakes the flag for a TUI launch). Keyed by the full invocation. */
const probeCache = new Map<string, { promise: Promise<number | null>; at: number }>();
/** Probes dedupe burst parallelism at startup; they must not memoize across
 * upgrades. The cache key (command path) survives CLI replacement, so an
 * unbounded cache pins a long-lived host to the pre-upgrade build time and
 * the daemon never converges to the newest build. One minute bounds both the
 * staleness and the re-probe cost (<100ms healthy). */
const PROBE_CACHE_TTL_MS = 60_000;

/**
 * Execute `<command> [prefixArgs…] --build-info` and parse the embedded build
 * identity. Result semantics:
 * - `> 0` — packaged artifact, value is its build timestamp (ms since epoch)
 * - `0`   — build-info-aware dev build (no injection; freshness incomparable)
 * - `null` — probe failed: legacy artifact without the flag, spawn error, or
 *   timeout (a legacy binary may treat the unknown flag as a TUI launch and
 *   hang — the timeout is the backstop)
 */
export function probeBinaryBuildTime(command: string, prefixArgs: readonly string[] = [], timeoutMs = 800): Promise<number | null> {
  const key = `${command}\u0000${prefixArgs.join(" ")}`;
  const cached = probeCache.get(key);
  if (cached && Date.now() - cached.at < PROBE_CACHE_TTL_MS) return cached.promise;
  if (cached) probeCache.delete(key);
  const probe = (async (): Promise<number | null> => {
    let child: ChildProcess;
    try {
      const { spawn } = await import("node:child_process");
      child = spawn(command, [...prefixArgs, "--build-info"], {
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      });
    } catch {
      return null;
    }
    return new Promise<number | null>((resolve) => {
      let out = "";
      let settled = false;
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
      const finish = (value: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        resolve(value);
      };
      child.on("error", () => finish(null));
      child.stdout?.on("data", (chunk) => {
        if (out.length < 65_536) out += String(chunk);
      });
      child.on("close", () => finish(parseBuildInfoProbe(out)));
    });
  })();
  probeCache.set(key, { promise: probe, at: Date.now() });
  return probe;
}

/**
 * Index of the winning candidate given probe results in candidate order.
 * Ranking: positive buildTimes compare numerically; a failed probe (null)
 * ranks below everything as -1; a dev build (0) ranks above a failed probe but
 * below any packaged artifact. Ties go to the earliest candidate, so callers
 * control the fallback by ordering — with the legacy all-unknown case reducing
 * to the caller's original preference.
 */
export function pickBestCandidateIndex(probes: readonly (number | null)[]): number {
  if (probes.length === 0) return -1;
  const rank = (p: number | null): number => (p === null ? -1 : p);
  let best = 0;
  for (let i = 1; i < probes.length; i++) {
    if (rank(probes[i]!) > rank(probes[best]!)) best = i;
  }
  return best;
}

/**
 * Probe every candidate in parallel and pick the freshest one. Dev protection:
 * when the FIRST candidate (the caller's own preference) is a build-info-aware
 * dev build (probe 0), it wins unconditionally — a developer running from
 * source opted into exactly that code, and voting never substitutes packaged
 * artifacts for it.
 */
export async function resolveBestDaemonCandidate(candidates: readonly DaemonCandidate[]): Promise<{ index: number; probes: (number | null)[] }> {
  const probes = await Promise.all(
    candidates.map((c) => (c.buildTime !== undefined ? Promise.resolve(c.buildTime) : probeBinaryBuildTime(c.command, c.prefixArgs))),
  );
  if (probes[0] === 0) return { index: 0, probes };
  return { index: pickBestCandidateIndex(probes), probes };
}

/**
 * Default candidate list: the caller's own launch first, then the installed
 * CLI when it exists and is not literally the same invocation. Ordering makes
 * the caller's preference the tie-breaker, preserving legacy behaviour when
 * nothing carries build info.
 */
export function defaultDaemonCandidates(command: string, args: readonly string[], callerBuildTime?: number): DaemonCandidate[] {
  const { prefixArgs } = splitDaemonArgs(args);
  const list: DaemonCandidate[] = [{ command, prefixArgs, label: "caller", ...(callerBuildTime !== undefined ? { buildTime: callerBuildTime } : {}) }];
  try {
    const installed = installedDaemonBinaryPath();
    const sameBinary = command === installed && prefixArgs.length === 0;
    if (!sameBinary && existsSync(installed)) {
      list.push({ command: installed, prefixArgs: [], label: "installed-cli" });
    }
  } catch {
    /* installed CLI unknown — caller-only voting */
  }
  return list;
}

export interface DiscoverOrSpawnResult {
  info: ServeInfo;
  /** Set only when a custom `spawner` was injected (tests). The default orphan
   * spawn never owns the daemon, so clients keep no IDE-child handle. */
  owned: ChildProcess | null;
}

/**
 * Prefer an already-running loopback daemon; otherwise orphan-spawn one and
 * wait for its lockfile. Do not kill the daemon on one client leaving — other
 * UIs may share it; the daemon exits on idle grace after the last client leaves.
 *
 * Binary freshness "voting": every candidate binary is probed for its embedded
 * buildTime; a running daemon advertising an older (or legacy/absent) buildTime
 * in serve.json is killed and respawned from the freshest candidate. The vote
 * converges to the newest build on the machine — replacement requires a
 * strictly-greater buildTime, so once the maximum hosts the daemon nothing can
 * displace it. Dev builds (buildTime 0) never participate: a dev daemon is
 * never auto-replaced and a dev caller never gets substituted. When no binary
 * carries build info at all, the legacy mtime heuristic decides as before.
 */
export async function discoverOrSpawnDaemon(opts: DiscoverOrSpawnOptions): Promise<DiscoverOrSpawnResult> {
  const candidates = opts.candidates ?? defaultDaemonCandidates(opts.command, opts.args, opts.callerBuildTime);
  const { serveArgs } = splitDaemonArgs(opts.args);
  const best = await resolveBestDaemonCandidate(candidates);
  const winner = candidates[best.index] ?? candidates[0];
  const launchCommand = winner?.command ?? opts.command;
  const launchArgs = winner ? [...winner.prefixArgs, ...serveArgs] : [...opts.args];
  const bestBuildTime = best.index >= 0 ? (best.probes[best.index] ?? null) : null;
  const launchDisplay = `${launchCommand} ${launchArgs.join(" ")}`;

  // Replacement vote against a live daemon. Positive-buildTime comparisons are
  // authoritative in both directions; the mtime fallback applies only when the
  // winning probe carries no information (null) — a fully legacy world.
  const shouldReplace = async (info: ServeInfo): Promise<boolean> => {
    if (bestBuildTime !== null && bestBuildTime > 0) {
      return shouldReplaceDaemonByBuildTime(info.buildTime, bestBuildTime);
    }
    if (bestBuildTime === null) return isDaemonBinaryStale(info);
    return false;
  };

  const existing = await readLiveServeInfo();
  if (existing) {
    // Install/upgrade put a newer build on disk than the live daemon hosts —
    // recycle so clients pick it up (schema, idle-exit, …).
    if (await shouldReplace(existing)) {
      if (!(await stopDaemonGracefully(existing))) stopRecordedDaemon(existing);
      await clearServeInfo();
      const port = portFromArgs(opts.args);
      // The daemon drains running turns before it exits, so replacement waits
      // for the port rather than killing a busy process.
      const deadline = Date.now() + (opts.waitMs ?? 15_000);
      while (port !== null && Date.now() < deadline && (await portInUse(port))) {
        await new Promise((r) => setTimeout(r, 200));
      }
    } else {
      return { info: existing, owned: null };
    }
  }

  // Port held but no (loopback) serve.json: a live daemon is almost certainly
  // there but momentarily undiscoverable (e.g. its lockfile was cleared by a
  // racing reader, or it advertises a non-loopback host). Spawning now would
  // hit EADDRINUSE and strand us in the wait-for-lockfile timeout. Wait for the
  // daemon's re-assert to republish serve.json instead of binding again.
  const port = portFromArgs(opts.args);
  if (port !== null && (await portInUse(port))) {
    const republished = await waitForLiveServeInfo(opts.waitMs ?? 15_000);
    if (republished) {
      if (!(await shouldReplace(republished))) {
        return { info: republished, owned: null };
      }
      if (!(await stopDaemonGracefully(republished))) stopRecordedDaemon(republished);
      await clearServeInfo();
      const deadline = Date.now() + (opts.waitMs ?? 15_000);
      while (Date.now() < deadline && (await portInUse(port))) {
        await new Promise((r) => setTimeout(r, 200));
      }
    } else if (await portInUse(port)) {
      throw new Error(`port ${port} is held by a process that is not a discoverable CodePilot daemon`);
    }
  }

  // Custom spawner (tests): keep a direct child handle for assertions.
  // Default: orphan spawn so the daemon is never an IDE/Electron child.
  if (opts.spawner) {
    const child = opts.spawner(launchCommand, launchArgs, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    try {
      child.stderr?.resume();
    } catch {
      /* ignore */
    }
    try {
      child.unref();
    } catch {
      /* ignore */
    }
    const info = await waitForLiveServeInfo(opts.waitMs ?? 15_000);
    if (!info) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      throw new Error(`CodePilot daemon did not publish ~/.codepilot/serve.json after starting \`${launchDisplay}\``);
    }
    return { info, owned: child };
  }

  spawnOrphanDaemon(launchCommand, launchArgs, {
    cwd: opts.cwd,
    env: opts.env,
  });
  const info = await waitForLiveServeInfo(opts.waitMs ?? 15_000);
  if (!info) {
    throw new Error(`CodePilot daemon did not publish ~/.codepilot/serve.json after starting \`${launchDisplay}\``);
  }
  return { info, owned: null };
}
