// Cross-process single-writer lease for a session's JSONL log.
//
// Ownership is a kernel lock on `<id>.lock` (flock / LockFileEx). The kernel
// drops the lock when the holder exits, so a killed or crashed writer cannot
// keep the session wedged and a paused writer cannot be declared dead by a
// missed heartbeat. The file also stores the owner record so a second opener
// can attach to a discoverable daemon. An older-format holder does not take the
// kernel lock; a live older-format pid is never reclaimed.

import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertValidSessionId, pruneEmptyTierDirs, resolveSessionDir } from "./paths.js";
import { type FlockHandle, tryKernelLock, unlockKernelLock } from "./sessionFlock.js";

/** Identity recorded in a session lock file. */
interface SessionLockOwner {
  /** Owning process id. Used to recognize an older-format holder and to
   * describe the current owner; kernel-lock liveness does not consult it. */
  pid: number;
  /** Unique id of this acquisition. A release only unlinks the file while the
   * recorded leaseId still matches. */
  leaseId?: string | undefined;
  /** When the lease was taken (epoch ms). */
  acquiredAt: number;
  /** Present on older-format leases. New leases omit it; reclaim never uses it. */
  heartbeatAt?: number | undefined;
  /** `kernel` marks a lease held by this lock implementation. */
  lockKind?: "kernel" | undefined;
  /** Host surface that took the lease (daemon / cli / tui …), advisory. */
  host?: string | undefined;
  /** Daemon discovery url without credentials so a second opener can attach to
   * the holder as a subscriber. Absent for non-daemon owners. */
  url?: string | undefined;
  /** Legacy field ignored on read and never written: lock files are readable
   * inside the sandbox tree, so bearer tokens must not live here. */
  token?: string | undefined;
}

/** Strip a bearer token query parameter from a URL before persisting or
 * returning lock metadata. */
export function stripLockUrlToken(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (!parsed.searchParams.has("token")) return url;
    parsed.searchParams.delete("token");
    const out = parsed.toString();
    return out.endsWith("?") ? out.slice(0, -1) : out;
  } catch {
    const out = url.replace(/([?&])token=[^&]*&?/g, "");
    return out.replace(/[?&]$/, "") || undefined;
  }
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
    super(`session ${sessionId} is owned by pid ${owner.pid}${owner.url ? ` (daemon ${owner.url})` : ""}`);
    this.name = "SessionLockedError";
  }
}

export function sessionLockPath(id: string): string {
  assertValidSessionId(id);
  return join(resolveSessionDir(id), `${id}.lock`);
}

/** Whether a pid is a live process. Old-version holders are recognized this
 * way; a kernel-lock holder is live because the lock itself is held. */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Read a lock file's owner, or null when absent/corrupt. */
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
      ...(parsed.lockKind === "kernel" ? { lockKind: "kernel" as const } : {}),
      ...(parsed.host ? { host: parsed.host } : {}),
      ...(parsed.url ? { url: stripLockUrlToken(parsed.url) } : {}),
    };
  } catch {
    return null;
  }
}

/** Old-version liveness: a holder that never took the kernel lock is live
 * while its pid is alive. Heartbeat age is ignored. */
export function isLockOwnerLive(owner: SessionLockOwner): boolean {
  if (owner.lockKind === "kernel") return pidAlive(owner.pid);
  return pidAlive(owner.pid);
}

function kernelHeldElsewhere(path: string): boolean {
  const probe = tryKernelLock(path);
  if (!probe) return true;
  unlockKernelLock(probe);
  return false;
}

/** The live owner of a session's write lease, or null when the session is free. */
export function liveSessionLockOwner(id: string): SessionLockOwner | null {
  const path = sessionLockPath(id);
  const held = inProcessHolders.get(id);
  if (held)
    return (
      readSessionLock(id) ?? {
        pid: process.pid,
        acquiredAt: 0,
        leaseId: held.leaseId,
        lockKind: "kernel",
      }
    );
  const owner = readSessionLock(id);
  if (kernelFileBusy(path)) {
    return owner ?? { pid: -1, acquiredAt: 0, lockKind: "kernel" };
  }
  if (owner && owner.lockKind !== "kernel" && pidAlive(owner.pid)) return owner;
  return null;
}

function kernelFileBusy(path: string): boolean {
  if (!existsSync(path)) return false;
  return kernelHeldElsewhere(path);
}

function writeOwner(path: string, owner: SessionLockOwner): void {
  // The lease is a kernel lock held on this inode, so the file is hardened in
  // place rather than atomically replaced; writeFileSync only applies `mode`
  // on create, so chmod also upgrades a pre-existing loose file.
  const safe: SessionLockOwner = { ...owner };
  delete safe.token;
  if (safe.url) safe.url = stripLockUrlToken(safe.url);
  writeFileSync(path, JSON.stringify(safe), { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* posix bits are advisory on some filesystems */
  }
}

/** In-process ownership table. The kernel lock is per process on POSIX, so a
 * second open in this process would succeed; this table is the in-process
 * exclusion. The kernel handle is released only with the last holder. */
const inProcessHolders = new Map<string, { leaseId: string; refcount: number; handle: FlockHandle }>();

function newLeaseId(): string {
  return `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function releaseInProcess(id: string, path: string, leaseId: string, released: { done: boolean }): void {
  if (released.done) return;
  released.done = true;
  const entry = inProcessHolders.get(id);
  if (!entry || entry.leaseId !== leaseId) return;
  entry.refcount -= 1;
  if (entry.refcount > 0) return;
  inProcessHolders.delete(id);
  const current = readSessionLock(id);
  if (!current || current.pid !== process.pid || (current.leaseId && current.leaseId !== leaseId)) {
    unlockKernelLock(entry.handle);
    return;
  }
  try {
    unlinkSync(path);
    pruneEmptyTierDirs(id);
  } catch {
    /* already gone */
  }
  unlockKernelLock(entry.handle);
}

function oldVersionHolder(owner: SessionLockOwner | null): SessionLockOwner | null {
  if (!owner || owner.lockKind === "kernel") return null;
  if (!pidAlive(owner.pid)) return null;
  return owner;
}

/**
 * Acquire the single-writer lease. A held kernel lock, or a live older-format
 * owner, raises SessionLockedError. A dead kernel holder is free because the
 * kernel already dropped its lock.
 */
export function acquireSessionLock(
  id: string,
  identity: Omit<SessionLockOwner, "pid" | "acquiredAt"> & {
    pid?: number | undefined;
  } = {},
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
      owner: readSessionLock(id) ?? {
        pid: process.pid,
        acquiredAt: 0,
        leaseId: shared.leaseId,
        lockKind: "kernel",
      },
      release(): void {
        releaseInProcess(id, path, shared.leaseId, released);
      },
    };
  }

  const handle = tryKernelLock(path);
  if (!handle) {
    const existing = readSessionLock(id) ?? {
      pid: -1,
      acquiredAt: 0,
      lockKind: "kernel" as const,
    };
    throw new SessionLockedError(id, existing);
  }

  const existing = readSessionLock(id);
  const legacy = oldVersionHolder(existing);
  if (legacy && legacy.pid !== (identity.pid ?? process.pid)) {
    unlockKernelLock(handle);
    throw new SessionLockedError(id, legacy);
  }
  if (legacy && legacy.pid === (identity.pid ?? process.pid)) {
    const sharedLeaseId = legacy.leaseId ?? newLeaseId();
    inProcessHolders.set(id, { leaseId: sharedLeaseId, refcount: 1, handle });
    const released = { done: false };
    return {
      sessionId: id,
      path,
      owner: legacy,
      release(): void {
        releaseInProcess(id, path, sharedLeaseId, released);
      },
    };
  }

  const leaseId = newLeaseId();
  const safeUrl = stripLockUrlToken(identity.url);
  const owner: SessionLockOwner = {
    pid: identity.pid ?? process.pid,
    leaseId,
    acquiredAt: Date.now(),
    lockKind: "kernel",
    ...(identity.host ? { host: identity.host } : {}),
    ...(safeUrl ? { url: safeUrl } : {}),
  };
  try {
    writeOwner(path, owner);
  } catch (err) {
    unlockKernelLock(handle);
    throw err;
  }
  inProcessHolders.set(id, { leaseId, refcount: 1, handle });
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
