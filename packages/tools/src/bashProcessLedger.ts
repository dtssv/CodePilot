// Durable record of bash children owned by this engine process.
//
// A graceful engine exit stops background jobs in memory. Packaging and daemon
// replacement kill the engine outright, so the exit hook never runs and the
// children (a Java server, a dev server) keep going. The next engine reads
// this ledger, plus job metadata left in the running state, and stops trees
// whose owner process is gone.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { projectsStateRoot } from "@codepilot/platform/projectState.js";
import { killBashProcessTree } from "./bashKillTree.js";

export interface BashProcessRecord {
  pid: number;
  ownerPid: number;
  /** ISO time recorded immediately after spawn. */
  startedAt: string;
  /** Job metadata path, when this child is a background job. */
  metaPath?: string | undefined;
}

interface LedgerFile {
  processes: BashProcessRecord[];
}

/** How far a live process's creation time may sit from the recorded spawn. */
const START_SKEW_BEFORE_MS = 120_000;
const START_SKEW_AFTER_MS = 15_000;

const live = new Map<number, BashProcessRecord>();

function ledgerPath(): string {
  return join(homedir(), ".codepilot", "bash-processes.json");
}

function pidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let ledgerCache: { path: string; mtimeMs: number; size: number; rows: BashProcessRecord[] } | null = null;
let releaseFlushTimer: ReturnType<typeof setTimeout> | undefined;

function cancelReleaseFlush(): void {
  if (!releaseFlushTimer) return;
  clearTimeout(releaseFlushTimer);
  releaseFlushTimer = undefined;
}

function readLedger(force = false): BashProcessRecord[] {
  const path = ledgerPath();
  try {
    const st = statSync(path);
    if (!force && ledgerCache && ledgerCache.path === path && ledgerCache.mtimeMs === st.mtimeMs && ledgerCache.size === st.size) {
      return ledgerCache.rows;
    }
    const raw = JSON.parse(readFileSync(path, "utf8")) as LedgerFile;
    if (!Array.isArray(raw.processes)) return [];
    const rows = raw.processes.filter((row) => row && typeof row.pid === "number" && typeof row.ownerPid === "number" && typeof row.startedAt === "string");
    ledgerCache = { path, mtimeMs: st.mtimeMs, size: st.size, rows };
    return rows;
  } catch {
    ledgerCache = null;
    return [];
  }
}

function writeLedger(records: BashProcessRecord[]): void {
  const path = ledgerPath();
  mkdirSync(join(homedir(), ".codepilot"), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const body = JSON.stringify({ processes: records } satisfies LedgerFile, null, 2);
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, path);
  let mtimeMs = 0;
  let size = body.length;
  try {
    const st = statSync(path);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    /* cache best-effort */
  }
  ledgerCache = { path, mtimeMs, size, rows: records.map((row) => ({ ...row })) };
}

function persistLive(): void {
  cancelReleaseFlush();
  const disk = readLedger().filter((row) => row.ownerPid !== process.pid && !live.has(row.pid));
  writeLedger([...disk, ...live.values()]);
}

/** Remember a bash child so a later engine can stop it if this one dies hard. */
export function recordBashProcess(pid: number | undefined, metaPath?: string): void {
  if (!pid || pid <= 0) return;
  const existing = live.get(pid);
  if (existing) {
    if (metaPath) existing.metaPath = metaPath;
    try {
      persistLive();
    } catch {
      /* recording must not fail the command */
    }
    return;
  }
  live.set(pid, {
    pid,
    ownerPid: process.pid,
    startedAt: new Date().toISOString(),
    ...(metaPath ? { metaPath } : {}),
  });
  try {
    persistLive();
  } catch {
    /* recording must not fail the command */
  }
}

/** Attach job metadata to an already recorded child (foreground timeout adoption). */
export function noteBashProcessJob(pid: number | undefined, metaPath: string): void {
  if (!pid || pid <= 0) return;
  const current = live.get(pid);
  if (!current) {
    recordBashProcess(pid, metaPath);
    return;
  }
  current.metaPath = metaPath;
  try {
    persistLive();
  } catch {
    /* best-effort */
  }
}

/** Drop a child that has exited. Coalesce the cleanup persist off the command's
 * completion path; a stale dead-pid row is harmless if the process exits first. */
export function releaseBashProcess(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (!live.delete(pid)) return;
  if (releaseFlushTimer) return;
  releaseFlushTimer = setTimeout(() => {
    releaseFlushTimer = undefined;
    try {
      persistLive();
    } catch {
      /* best-effort */
    }
  }, 50);
  releaseFlushTimer.unref?.();
}

function linuxStartMs(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const fields = stat.slice(close + 2).split(" ");
    const ticks = Number(fields[19]);
    const btimeLine = readFileSync("/proc/stat", "utf8")
      .split("\n")
      .find((line) => line.startsWith("btime "));
    const btime = Number(btimeLine?.slice(6));
    if (!Number.isFinite(ticks) || !Number.isFinite(btime)) return null;
    return (btime + ticks / 100) * 1000;
  } catch {
    return null;
  }
}

interface ProcessIdentity {
  startedMs: number;
  parentPid: number;
}

function linuxIdentity(pid: number): ProcessIdentity | null {
  const startedMs = linuxStartMs(pid);
  if (startedMs === null) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const fields = stat.slice(close + 2).split(" ");
    const parentPid = Number(fields[1]);
    if (!Number.isFinite(parentPid)) return null;
    return { startedMs, parentPid };
  } catch {
    return null;
  }
}

function processIdentities(pids: number[]): Map<number, ProcessIdentity> {
  const unique = [...new Set(pids.filter((pid) => pid > 0))];
  const found = new Map<number, ProcessIdentity>();
  if (process.platform === "linux") {
    for (const pid of unique) {
      const id = linuxIdentity(pid);
      if (id) found.set(pid, id);
    }
    return found;
  }
  if (process.platform === "darwin") {
    if (unique.length === 0) return found;
    try {
      const out = execFileSync("ps", ["-o", "pid=,ppid=,lstart=", "-p", unique.join(",")], {
        encoding: "utf8",
        timeout: 10_000,
      });
      for (const line of out.split("\n")) {
        const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (!match) continue;
        const startedMs = Date.parse(match[3] ?? "");
        if (!Number.isFinite(startedMs)) continue;
        found.set(Number(match[1]), { startedMs, parentPid: Number(match[2]) });
      }
    } catch {
      /* ps unavailable */
    }
    return found;
  }
  if (process.platform === "win32") {
    for (let i = 0; i < unique.length; i += 30) {
      const chunk = unique.slice(i, i + 30);
      const filter = chunk.map((pid) => `ProcessId=${pid}`).join(" OR ");
      try {
        const out = execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $_.ParentProcessId }`,
          ],
          { encoding: "utf8", timeout: 15_000, windowsHide: true },
        );
        for (const line of out.split(/\r?\n/)) {
          const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/);
          if (!match) continue;
          found.set(Number(match[1]), {
            startedMs: Number(match[2]),
            parentPid: Number(match[3]),
          });
        }
      } catch {
        /* identity probe failed — caller refuses to kill */
      }
    }
  }
  return found;
}

function sameSpawn(recordedAt: string, startedMs: number | undefined): boolean {
  const recorded = Date.parse(recordedAt);
  if (!Number.isFinite(recorded) || startedMs === undefined) return false;
  return startedMs >= recorded - START_SKEW_BEFORE_MS && startedMs <= recorded + START_SKEW_AFTER_MS;
}

function markJobKilled(metaPath: string | undefined): void {
  if (!metaPath || !existsSync(metaPath)) return;
  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
      status?: string | undefined;
      finishedAt?: string | undefined;
    };
    if (meta.status !== "running" && meta.status !== "unknown") return;
    meta.status = "killed";
    meta.finishedAt = new Date().toISOString();
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
  } catch {
    /* metadata is advisory */
  }
}

function runningJobRecords(): BashProcessRecord[] {
  const root = projectsStateRoot();
  let projects: string[] = [];
  try {
    projects = readdirSync(root);
  } catch {
    return [];
  }
  const found: BashProcessRecord[] = [];
  for (const project of projects) {
    const dir = join(root, project, "jobs");
    let files: string[] = [];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const metaPath = join(dir, file);
      try {
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
          status?: string | undefined;
          pid?: number | undefined;
          startedAt?: string | undefined;
        };
        if (meta.status !== "running" || typeof meta.pid !== "number" || typeof meta.startedAt !== "string") continue;
        found.push({
          pid: meta.pid,
          ownerPid: 0,
          startedAt: meta.startedAt,
          metaPath,
        });
      } catch {
        /* skip unreadable metadata */
      }
    }
  }
  return found;
}

/**
 * Stop bash trees left behind by an engine that exited without cleanup.
 * A child whose owner process is still alive is left alone.
 * @returns number of trees signaled.
 */
export async function reapOrphanedBashProcesses(): Promise<number> {
  const candidates = new Map<number, BashProcessRecord>();
  for (const row of [...readLedger(true), ...runningJobRecords()]) {
    if (!candidates.has(row.pid)) candidates.set(row.pid, row);
    else if (row.metaPath && !candidates.get(row.pid)?.metaPath) {
      candidates.set(row.pid, {
        ...candidates.get(row.pid)!,
        metaPath: row.metaPath,
      });
    }
  }

  const kept: BashProcessRecord[] = [];
  const needsIdentity: BashProcessRecord[] = [];
  let signaled = 0;

  for (const row of candidates.values()) {
    if (row.ownerPid === process.pid) {
      kept.push(row);
      continue;
    }
    const ownerAlive = row.ownerPid > 0 && pidAlive(row.ownerPid);
    if (ownerAlive) {
      kept.push(row);
      continue;
    }
    // A dead child can neither hold resources nor be killed; drop it without
    // paying for an OS process-identity query (a spawned shell on Windows).
    if (!pidAlive(row.pid)) {
      markJobKilled(row.metaPath);
      continue;
    }
    // Only live children whose owner is gone need creation-time / parent
    // identity. Keeping this list narrow avoids slow probes on stale rows.
    needsIdentity.push(row);
  }

  const identities = processIdentities(needsIdentity.map((row) => row.pid));
  for (const row of needsIdentity) {
    // Job metadata from an older engine has no owner pid. A live parent means
    // that engine is still running, so this startup must not take its jobs.
    if (row.ownerPid === 0) {
      const parent = identities.get(row.pid)?.parentPid;
      if (!parent || pidAlive(parent)) {
        kept.push(row);
        continue;
      }
    }
    if (!sameSpawn(row.startedAt, identities.get(row.pid)?.startedMs)) {
      // Live pid, but not the process we started. Drop the stale record.
      continue;
    }
    killBashProcessTree(row.pid, "SIGKILL");
    markJobKilled(row.metaPath);
    signaled += 1;
  }

  try {
    const disk = kept.filter((row) => !live.has(row.pid));
    writeLedger([...disk, ...live.values()]);
  } catch {
    /* best-effort */
  }
  return signaled;
}

/** Stop every bash child this process recorded, including foreground commands. */
export function killOwnedBashProcesses(): void {
  for (const row of live.values()) {
    killBashProcessTree(row.pid, "SIGKILL");
    markJobKilled(row.metaPath);
  }
  live.clear();
  try {
    persistLive();
  } catch {
    /* best-effort */
  }
}
