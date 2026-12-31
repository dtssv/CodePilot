// Discovery file for a running `codepilot serve --web`. Written on
// startup, removed on exit, so `codepilot chat` / `codepilot-tui` can
// detect a live server and attach instead of starting a conflicting
// in-process engine. Only loopback servers are advertised.

import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ServeInfo {
  /** ws:// URL (without token). */
  url: string;
  /** Auth token (may be empty when --no-auth). */
  token: string;
  /** Server process id, used to check liveness. */
  pid: number;
  /** Host the server bound to. */
  host: string;
  /** Port. */
  port: number;
  /** When it started (ISO). */
  startedAt: string;
  /** Optional package / CLI version string. */
  version?: string | undefined;
  /**
   * Build identity of the binary hosting this daemon (ms since epoch at
   * package time). Compared by clients voting on daemon replacement — see
   * buildInfo.ts. Absent means a legacy (pre-build-info) daemon; 0 means a
   * dev/source build, which is never auto-replaced because its freshness is
   * not comparable to packaged artifacts.
   */
  buildTime?: number | undefined;
  /** Short git sha of the hosting binary's packaged commit, when known. */
  buildSha?: string | undefined;
  /** OS start stamp of the daemon process, captured at advertise time. */
  procStart?: string | undefined;
  /** Executable path or command name of the daemon process. */
  executable?: string | undefined;
  /** Last heartbeat written by the daemon; stale records are not live even if
   * the OS has since reused the pid. */
  heartbeatAt?: number | undefined;
  /**
   * Unix domain socket path when the daemon listens on one instead of TCP.
   * UDS is local-only by construction, so its presence satisfies the
   * loopback-only discovery guard. The `url` field carries the ws+unix form.
   */
  socketPath?: string | undefined;
}

/** Resolve the base CodePilot data directory, honoring CODEPILOT_HOME when set. */
function codepilotHome(): string {
  const override = process.env.CODEPILOT_HOME?.trim();
  return override || join(homedir(), ".codepilot");
}

function serveInfoPath(): string {
  return join(codepilotHome(), "serve.json");
}

/** Default unix socket for `serve --socket` given bare — inside the
 * owner-only data dir so filesystem permissions match the token file's. */
export function defaultDaemonSocketPath(): string {
  return join(codepilotHome(), "daemon.sock");
}

/** Alias path from the shared-daemon plan (`server.json`). */
function serverJsonPath(): string {
  return join(codepilotHome(), "server.json");
}

async function writeIfChanged(path: string, body: string, dir: string): Promise<void> {
  try {
    if ((await readFile(path, "utf-8")) === body) return;
  } catch {
    /* absent or unreadable: write below */
  }
  await mkdir(dir, { recursive: true });
  // The file carries a bearer token that authorizes arbitrary command
  // execution as this user, so it is owner-only even on a shared host. The
  // writeFile mode applies only at creation; chmod tightens existing files.
  await writeFile(path, body, { encoding: "utf-8", mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
}

/** Serialize discovery-file mutations so overlapping writers and clears can
 * never interleave the two alias files or land out of order. Best-effort
 * callers remain fail-soft: the queue itself never rejects. */
let mutationQueue: Promise<void> = Promise.resolve();

function enqueueMutation(task: () => Promise<void>): Promise<void> {
  const next = mutationQueue.then(task, task);
  mutationQueue = next.catch(() => undefined);
  return next;
}

/** Write the discovery file. Best-effort; never throws. */
export async function writeServeInfo(info: ServeInfo): Promise<void> {
  const dir = codepilotHome();
  const body = JSON.stringify(info, null, 2);
  const paths = [serveInfoPath(), serverJsonPath()];
  await enqueueMutation(async () => {
    try {
      for (const path of paths) {
        await writeIfChanged(path, body, dir);
      }
    } catch {
      /* best-effort */
    }
  });
}

/** Remove the discovery file (on server shutdown). Best-effort. */
export async function clearServeInfo(): Promise<void> {
  const paths = [serveInfoPath(), serverJsonPath()];
  await enqueueMutation(async () => {
    for (const path of paths) {
      try {
        await unlink(path);
      } catch {
        /* already gone */
      }
    }
  });
}

/** WebSocket URL including token for attaching clients. */
export function serveInfoWsUrl(info: ServeInfo): string {
  const base = info.url.replace(/\/$/, "");
  if (!info.token) return base;
  return `${base}${base.includes("?") ? "&" : "?"}token=${encodeURIComponent(info.token)}`;
}

/** Whether a pid is a live process. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the discovery file and return it only when it describes a LIVE,
 * loopback server. Returns null otherwise (no file, dead pid, non-loopback,
 * or malformed). Callers treat null as "no server — run in-process".
 */
async function readServeInfoFile(): Promise<ServeInfo | null> {
  for (const path of [serveInfoPath(), serverJsonPath()]) {
    try {
      const info = JSON.parse(await readFile(path, "utf-8")) as ServeInfo;
      if (info?.url && typeof info.pid === "number") return info;
    } catch {
      /* try next */
    }
  }
  return null;
}

const HEARTBEAT_STALE_MS = 45_000;

export async function readLiveServeInfo(): Promise<ServeInfo | null> {
  const info = await readServeInfoFile();
  if (!info) return null;
  // Only auto-attach to loopback servers — a unix socket is local-only by
  // construction (stronger than loopback), so it satisfies the guard too.
  const loopback = info.host === "127.0.0.1" || info.host === "localhost" || info.host === "::1";
  if (!loopback && typeof info.socketPath !== "string") return null;
  if (!pidAlive(info.pid)) {
    // Stale file from a crashed server — clean it up.
    await clearServeInfo();
    return null;
  }
  // Pid reuse: verify OS process identity where it is cheap to read. Windows
  // skips the PowerShell start-stamp probe on this hot path and relies on the
  // daemon's heartbeat instead.
  if (process.platform !== "win32" && (info.procStart || info.executable)) {
    try {
      const { identityMatches, readProcessIdentity } = await import("./processIdentity.js");
      const live = readProcessIdentity(info.pid);
      if (!identityMatches(info, live)) {
        await clearServeInfo();
        return null;
      }
    } catch {
      await clearServeInfo();
      return null;
    }
  }
  if (typeof info.heartbeatAt === "number" && Date.now() - info.heartbeatAt > HEARTBEAT_STALE_MS) {
    await clearServeInfo();
    return null;
  }
  return info;
}

/** Default path of the installed unified CLI binary. */
export function installedDaemonBinaryPath(): string {
  const name = process.platform === "win32" ? "codepilot.exe" : "codepilot";
  return join(codepilotHome(), "bin", name);
}

/**
 * True when `~/.codepilot/bin/codepilot` is newer than the running daemon's
 * `startedAt` (install/upgrade replaced the binary under a live process).
 * Callers should kill + respawn so the new build is what clients talk to.
 *
 * Legacy fallback only: this mtime proxy cannot compare binaries across
 * distribution channels (an IDE bundle started after the install is "fresh"
 * even when its code is older). Prefer build-time voting via
 * {@link shouldReplaceDaemonByBuildTime} whenever either side carries an
 * embedded buildTime.
 */
export async function isDaemonBinaryStale(info: ServeInfo, binaryPath: string = installedDaemonBinaryPath()): Promise<boolean> {
  try {
    const { stat } = await import("node:fs/promises");
    const st = await stat(binaryPath);
    const started = Date.parse(info.startedAt);
    if (!Number.isFinite(started)) return false;
    // 2s skew so a daemon we just spawned is never treated as stale.
    return st.mtimeMs > started + 2_000;
  } catch {
    return false;
  }
}

/**
 * Daemon-replacement vote: should the daemon advertising `daemonBuildTime`
 * (serve.json field; `undefined` = legacy pre-build-info daemon) be replaced
 * by a candidate binary whose probe yielded `candidateBuildTime`
 * (`0` = dev build, negative/`0`-ish unknown = probe failed)?
 *
 * Rules:
 * - A candidate without a positive buildTime never replaces anything — dev
 *   builds and failed probes carry no freshness information.
 * - A daemon advertising buildTime 0 is a dev/source build and is never
 *   auto-replaced: a developer running from source did so on purpose.
 * - A legacy daemon (no buildTime field) yields to any build-time-aware
 *   candidate — that is the upgrade adoption path.
 * - Otherwise strictly-newer wins. Equal never replaces, so once the newest
 *   build hosts the daemon no client can displace it: the vote converges to
 *   the global maximum instead of oscillating.
 */
export function shouldReplaceDaemonByBuildTime(daemonBuildTime: number | undefined, candidateBuildTime: number): boolean {
  if (!(candidateBuildTime > 0)) return false;
  if (daemonBuildTime === 0) return false;
  if (daemonBuildTime === undefined) return true;
  return candidateBuildTime > daemonBuildTime;
}
