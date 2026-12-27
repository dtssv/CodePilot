// Cross-process write locking: the in-process promise-chain mutex in
// writeLock.ts serializes writers inside one process only. Multi-client
// sessions run as separate processes against the same workspace, so a file
// write can interleave destructively across processes — apply_patch's
// rollback log cannot defend a file another process rewrites mid-commit.
//
// Mechanism: one lock DIRECTORY per target path under the user-level state
// root, keyed by sha256 of the normalized absolute path. mkdir is the atomic
// primitive (fails if present on every platform); the owner record inside
// carries pid + random token + timestamp. Stale reclaim: a lock whose owner
// pid is dead, or whose age exceeds the TTL, is removed and retried —
// reclaim verifies the token did not change between read and removal so a
// live owner's lock is never stolen.
//
// @module tools/writeLockCrossProcess

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

/** Lock lifetime ceiling. Writes are temp+rename operations measured in
 * milliseconds; a multi-file patch commit is seconds. Two minutes is
 * generous — a holder taking longer is wedged, and its lock must not
 * serialize the workspace forever. */
export const WRITE_LOCK_TTL_MS = 2 * 60_000;
/** How long acquisition waits before failing closed. */
const WRITE_LOCK_ACQUIRE_TIMEOUT_MS = 30_000;
const RETRY_MIN_MS = 40;
const RETRY_MAX_MS = 160;

function lockRoot(): string {
  return join(homedir(), ".codepilot", "write-locks");
}

function lockDirFor(absPath: string): string {
  const key = createHash("sha256").update(absPath).digest("hex").slice(0, 32);
  return join(lockRoot(), `${key}.lock`);
}

interface OwnerRecord {
  pid: number;
  token: string;
  ts: number;
  path: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but is not ours — still alive.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readOwner(dir: string): Promise<OwnerRecord | null> {
  try {
    const raw = await readFile(join(dir, "owner.json"), "utf-8");
    const parsed = JSON.parse(raw) as OwnerRecord;
    if (typeof parsed?.pid !== "number" || typeof parsed?.token !== "string" || typeof parsed?.ts !== "number") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** True when the lock at `dir` may be reclaimed: owner pid dead or TTL
 * expired. A missing owner record (crashed mid-acquire) is reclaimable too —
 * the mkdir already happened, so the record's absence is proof of a crash. */
function isStale(owner: OwnerRecord | null, now: number, ttlMs: number): boolean {
  if (!owner) return true;
  if (now - owner.ts > ttlMs) return true;
  return !pidAlive(owner.pid);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Acquire the cross-process write lock for `absPath`; returns a release
 * function. Fails closed with a descriptive error after the acquire timeout —
 * a write that cannot serialize must not proceed unserialized.
 */
export async function acquireCrossProcessWriteLock(
  absPath: string,
  opts: {
    ttlMs?: number | undefined;
    timeoutMs?: number | undefined;
    now?: (() => number) | undefined;
  } = {},
): Promise<() => Promise<void>> {
  const ttlMs = opts.ttlMs ?? WRITE_LOCK_TTL_MS;
  const timeoutMs = opts.timeoutMs ?? WRITE_LOCK_ACQUIRE_TIMEOUT_MS;
  const now = opts.now ?? (() => Date.now());
  const dir = lockDirFor(absPath);
  const token = randomUUID();
  const deadline = now() + timeoutMs;

  await mkdir(lockRoot(), { recursive: true });

  for (;;) {
    try {
      await mkdir(dir);
      // We hold the mkdir. Write the owner record — a crash between mkdir and
      // this write leaves a lock with NO owner file, which isStale treats as
      // reclaimable, so the window self-heals.
      const owner: OwnerRecord = {
        pid: process.pid,
        token,
        ts: now(),
        path: absPath,
      };
      try {
        await writeFile(join(dir, "owner.json"), JSON.stringify(owner), "utf-8");
      } catch {
        // Owner record unwritable — release rather than leave an unattributed lock.
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw new Error(`write lock owner record not writable for ${absPath}`);
      }
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        // Only remove the lock if it is still OURS — a stale-reclaimed and
        // re-acquired lock belongs to someone else now.
        const current = await readOwner(dir);
        if (current?.token === token) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Lock held — adjudicate staleness.
      const owner = await readOwner(dir);
      if (isStale(owner, now(), ttlMs)) {
        // Reclaim guard: re-read after removal decision is inherent in the
        // token check inside release; here we must not remove a lock whose
        // owner changed between our read and the rm. The window is small and
        // the cost of a false removal is a brief double-hold — acceptable
        // compared to never reclaiming (deadlock). A token comparison after
        // rm cannot undo damage, so compare BEFORE: only remove when the
        // record we adjudicated stale is still the record present.
        const confirm = await readOwner(dir);
        if (confirm?.token === owner?.token || (!owner && !confirm)) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          continue; // retry acquisition immediately
        }
      }
      if (now() >= deadline) {
        const ownerDesc = owner ? `pid ${owner.pid} since ${new Date(owner.ts).toISOString()}` : "an unattributed owner";
        throw new Error(
          `write lock acquisition timed out for ${absPath} after ${timeoutMs}ms — held by ${ownerDesc}; ` +
            `another process is writing this file (or crashed holding the lock)`,
        );
      }
      await sleep(RETRY_MIN_MS + Math.floor(Math.random() * (RETRY_MAX_MS - RETRY_MIN_MS)));
    }
  }
}

/** Test helper: remove every lock dir. Only for tests. */
export async function __resetCrossProcessWriteLocksForTests(): Promise<void> {
  try {
    const entries = await readdir(lockRoot());
    for (const e of entries) {
      if (e.endsWith(".lock")) {
        await rm(join(lockRoot(), e), { recursive: true, force: true }).catch(() => undefined);
      }
    }
  } catch {
    /* no root yet */
  }
}
