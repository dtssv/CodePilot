// Cross-process single-writer lease for a session's JSONL log.
//
// An advisory lease file (`<id>.lock`, O_EXCL) prevents two processes from
// appending the same session at once. Holds owner pid (liveness) plus daemon
// discovery info for attach redirect; stale locks reclaimed once the pid is dead.

import { openSync, writeSync, closeSync, readFileSync, unlinkSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { pruneEmptyTierDirs, resolveSessionDir } from "./paths.js";
import { assertValidSessionId } from "./paths.js";

/** Identity recorded in a session lock file. */
interface SessionLockOwner {
  /** Owning process id, checked for liveness on acquire. */
  pid: number;
  /** Unique id of this acquisition. A release only unlinks the file while the
   * recorded leaseId still matches, so a stale holder can never delete the
   * lock a reclaimer (or a later in-process acquisition) since wrote. */
  leaseId?: string;
  /** When the lease was taken (epoch ms). */
  acquiredAt: number;
  /** Last heartbeat (epoch ms). Written at creation and refreshed by the
   * holder; its presence marks a heartbeat-aware lease. */
  heartbeatAt?: number;
  /** Host surface that took the lease (daemon / cli / tui …), advisory. */
  host?: string;
  /** Daemon discovery url (ws://…, no token) so a second opener can attach to
   * the holder as a subscriber. Absent for non-daemon owners. */
  url?: string;
  /** Daemon auth token for the attach url. Absent when the owner is not a
   * discoverable daemon or runs with --no-auth. */
  token?: string;
}

/** A held writer lease. Call release() on dispose. */
export interface SessionLease {
  readonly sessionId: string;
  readonly path: string;
  readonly owner: SessionLockOwner;
  release(): void;
}

/** Error thrown when a live owner already holds the write lease. Carries the
 * holder's identity so a client can attach to the holding daemon as a
 * subscriber (or open read-only) instead of competing for the write path. */
export class SessionLockedError extends Error {
  readonly code = "SESSION_LOCKED";
  constructor(
    readonly sessionId: string,
    readonly owner: SessionLockOwner,
  ) {
    super(
      `session ${sessionId} is owned by pid ${owner.pid}` +
        (owner.url ? ` (daemon ${owner.url})` : ""),
    );
    this.name = "SessionLockedError";
  }
}

export function sessionLockPath(id: string): string {
  assertValidSessionId(id);
  return join(resolveSessionDir(id), `${id}.lock`);
}

/** Whether a pid is a live process. Mirrors the serve-discovery liveness check
 * so a dead owner's lease is reclaimable on every platform. */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH: no such process → dead. EPERM: exists but not ours → alive.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Read a lock file's owner, or null when absent/corrupt. A corrupt lock is
 * reported as null (treated as reclaimable) rather than throwing, so a damaged
 * lock can never permanently wedge a session. */
export function readSessionLock(id: string): SessionLockOwner | null {
  try {
    const raw = readFileSync(sessionLockPath(id), "utf-8");
    const parsed = JSON.parse(raw) as Partial<SessionLockOwner>;
    if (typeof parsed.pid !== "number") return null;
    return {
      pid: parsed.pid,
      acquiredAt: typeof parsed.acquiredAt === "number" ? parsed.acquiredAt : 0,
      ...(typeof parsed.leaseId === "string" ? { leaseId: parsed.leaseId } : {}),
      ...(typeof parsed.heartbeatAt === "number" ? { heartbeatAt: parsed.heartbeatAt } : {}),
      ...(parsed.host ? { host: parsed.host } : {}),
      ...(parsed.url ? { url: parsed.url } : {}),
      ...(parsed.token ? { token: parsed.token } : {}),
    };
  } catch {
    return null;
  }
}

/** The live owner of a session's write lease, or null when the session is free
 * (no lock, or the lock's owner is dead). Used by session/list to surface a
 * `liveWriter` flag and by destructive ops to refuse while a writer holds it. */
/** Heartbeat cadence and lease time-to-live. Three missed beats mark the
 * lease dead — a pid recycled by an unrelated process can no longer keep a
 * stale lock looking alive, because the recycler never refreshes the file. */
const LOCK_HEARTBEAT_INTERVAL_MS = 15_000;
export const LOCK_HEARTBEAT_TTL_MS = 45_000;

/** Liveness of a recorded owner. Heartbeat-aware leases (heartbeatAt present,
 * which every new lease is from birth) require BOTH a live pid and a fresh
 * heartbeat; legacy leases written before heartbeats existed fall back to
 * pid-only liveness so a live old-version holder is never stolen mid-upgrade. */
export function isLockOwnerLive(owner: SessionLockOwner, now = Date.now()): boolean {
  if (!pidAlive(owner.pid)) return false;
  if (owner.heartbeatAt === undefined) return true;
  return now - owner.heartbeatAt <= LOCK_HEARTBEAT_TTL_MS;
}

export function liveSessionLockOwner(id: string): SessionLockOwner | null {
  const owner = readSessionLock(id);
  if (!owner) return null;
  return isLockOwnerLive(owner) ? owner : null;
}

function writeOwner(fd: number, owner: SessionLockOwner): void {
  writeSync(fd, JSON.stringify(owner));
}

/** In-process ownership table. The lock file arbitrates across processes;
 * this table arbitrates across holders inside this process. The file is only
 * unlinked when the last in-process holder releases, so an early dispose of
 * one Session can never drop the lease another live Session still relies on. */
const inProcessHolders = new Map<string, { leaseId: string; refcount: number }>();

/** One heartbeat timer per session per process. Rewrites the owner record
 * atomically (tmp + rename) so a torn beat can never make the lock read as
 * corrupt-and-reclaimable while the true owner is alive. unref'd: a lease
 * must never hold the process open on its own. */
const heartbeats = new Map<string, ReturnType<typeof setInterval>>();

function heartbeatOnce(id: string, leaseId: string): void {
  const current = readSessionLock(id);
  if (!current || current.pid !== process.pid || current.leaseId !== leaseId) return;
  const next = { ...current, heartbeatAt: Date.now() };
  const path = sessionLockPath(id);
  const tmp = `${path}.beat-${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify(next));
    renameSync(tmp, path);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      /* best-effort cleanup */
    }
  }
}

function startHeartbeat(id: string, leaseId: string): void {
  if (heartbeats.has(id)) return;
  heartbeatOnce(id, leaseId);
  const timer = setInterval(() => heartbeatOnce(id, leaseId), LOCK_HEARTBEAT_INTERVAL_MS);
  timer.unref();
  heartbeats.set(id, timer);
}

function stopHeartbeat(id: string): void {
  const timer = heartbeats.get(id);
  if (timer) clearInterval(timer);
  heartbeats.delete(id);
}

function newLeaseId(): string {
  return `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function releaseInProcess(id: string, path: string, leaseId: string, released: { done: boolean }): void {
  if (released.done) return;
  released.done = true;
  const entry = inProcessHolders.get(id);
  if (entry && entry.leaseId === leaseId) {
    entry.refcount -= 1;
    if (entry.refcount > 0) return;
    inProcessHolders.delete(id);
    stopHeartbeat(id);
  } else if (entry) {
    return;
  }
  const current = readSessionLock(id);
  if (!current) return;
  if (current.pid !== process.pid) return;
  if (current.leaseId && current.leaseId !== leaseId) return;
  try {
    unlinkSync(path);
    // An opened-then-abandoned session's lock is the only file in its tiered
    // day chain — prune the empties so it leaves no trace.
    pruneEmptyTierDirs(id);
  } catch {
    /* already gone */
  }
}

/**
 * Acquire the single-writer lease via `<id>.lock` (O_EXCL). A live owner →
 * SessionLockedError (identity included for redirect); a dead/corrupt owner is
 * reclaimed. Reclaim races resolve by retrying the exclusive create.
 */
export function acquireSessionLock(
  id: string,
  identity: Omit<SessionLockOwner, "pid" | "acquiredAt"> & { pid?: number } = {},
): SessionLease {
  const path = sessionLockPath(id);
  mkdirSync(dirname(path), { recursive: true });

  const shared = inProcessHolders.get(id);
  if (shared) {
    shared.refcount += 1;
    const released = { done: false };
    return {
      sessionId: id,
      path,
      owner: readSessionLock(id) ?? { pid: process.pid, acquiredAt: 0, leaseId: shared.leaseId },
      release(): void {
        releaseInProcess(id, path, shared.leaseId, released);
      },
    };
  }

  const leaseId = newLeaseId();
  const now = Date.now();
  const owner: SessionLockOwner = {
    pid: identity.pid ?? process.pid,
    leaseId,
    acquiredAt: now,
    heartbeatAt: now,
    ...(identity.host ? { host: identity.host } : {}),
    ...(identity.url ? { url: identity.url } : {}),
    ...(identity.token ? { token: identity.token } : {}),
  };

  // Bounded retry so a reclaim race (unlink then re-create) converges.
  for (let attempt = 0; attempt < 5; attempt++) {
    let fd: number;
    try {
      // 0600: the owner record can carry a daemon auth token.
      fd = openSync(path, "wx", 0o600); // O_CREAT | O_EXCL | O_WRONLY
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Lock exists. Three cases:
      //  - owned by a live OTHER process → refuse (cross-process single-writer);
      //  - owned by THIS process → reentrant share. The registry normally
      //    intercepts this before the file is even read; reaching it here means
      //    the file was written by a holder this registry does not know (a
      //    legacy or foreign-code acquisition), so join it leniently rather
      //    than wedge the session.
      //  - owner dead / corrupt → stale, reclaim and retry the exclusive create.
      const existing = liveSessionLockOwner(id);
      if (existing && existing.pid !== owner.pid) {
        throw new SessionLockedError(id, existing);
      }
      if (existing && existing.pid === owner.pid) {
        const sharedLeaseId = existing.leaseId ?? leaseId;
        inProcessHolders.set(id, { leaseId: sharedLeaseId, refcount: 1 });
        startHeartbeat(id, sharedLeaseId);
        const released = { done: false };
        return {
          sessionId: id,
          path,
          owner: existing,
          release(): void {
            releaseInProcess(id, path, sharedLeaseId, released);
          },
        };
      }
      try {
        unlinkSync(path);
      } catch {
        /* someone else may have reclaimed it first — retry the create */
      }
      continue;
    }
    try {
      writeOwner(fd, owner);
    } finally {
      closeSync(fd);
    }
    inProcessHolders.set(id, { leaseId, refcount: 1 });
    startHeartbeat(id, leaseId);
    const released = { done: false };
    return {
      sessionId: id,
      path,
      owner,
      release(): void {
        releaseInProcess(id, path, leaseId, released);
      },
    };
  }
  // Exhausted retries: a live owner kept winning the race.
  const existing = liveSessionLockOwner(id) ?? { pid: -1, acquiredAt: 0 };
  throw new SessionLockedError(id, existing);
}
