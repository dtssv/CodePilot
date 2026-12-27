// Owner fencing for detached subagent control: cross-process ownership of a
// spec dir's control bridges (steer mailbox, completion delivery). Mirrors
// the session writer lease semantics — local filesystem claim, pid liveness,
// leaseId fencing — because the job control plane must not invent a second
// ownership model. One owner at a time: the claim file is the arbiter,
// atomic rename makes takeover races last-writer-wins, and every control
// write re-verifies the lease before touching the mailbox.
// @module subagent/detachedOwner

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/** On-disk ownership claim for one detached spec dir. */
interface DetachedOwnerClaim {
  pid: number;
  leaseId: string;
  claimedAt: number;
}

function ownerPath(dir: string): string {
  return join(dir, "owner.json");
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Read the current claim, or null when absent/corrupt. A corrupt claim is
 * treated as absent: takeover is always safe because a live owner can
 * re-verify its own lease and the worst case is a refused steer. */
export async function readOwnerClaim(dir: string): Promise<DetachedOwnerClaim | null> {
  try {
    const parsed = JSON.parse(await readFile(ownerPath(dir), "utf8")) as Partial<DetachedOwnerClaim>;
    if (typeof parsed.pid !== "number" || typeof parsed.leaseId !== "string") return null;
    return {
      pid: parsed.pid,
      leaseId: parsed.leaseId,
      claimedAt: typeof parsed.claimedAt === "number" ? parsed.claimedAt : 0,
    };
  } catch {
    return null;
  }
}

/** Atomically install a claim — tmp-write + rename, so readers never see
 * a torn claim. Only invoked inside the claim mutex. */
async function installClaim(dir: string, claim: DetachedOwnerClaim): Promise<void> {
  const tmp = join(dir, `owner.${claim.leaseId}.tmp`);
  await writeFile(tmp, JSON.stringify(claim));
  await rename(tmp, ownerPath(dir));
}

/** mkdir is the one filesystem primitive that is atomic AND exclusive on
 * every supported platform: exactly one contender creates the directory.
 * The claim critical section (read → decide → write) must be serialized —
 * re-read arbitration without a mutex is nondeterministic because a loser
 * can re-read before the winner's rename lands, letting BOTH believe they
 * won. The lock dir carries the claimant pid for stale-breaking. */
async function withClaimMutex<T>(dir: string, fn: () => Promise<T>): Promise<T | null> {
  // The holder pid rides in the lock directory NAME — a single atomic mkdir
  // carries identity, so no two-step window exists where a contender could
  // break a lock whose pid file is not yet written.
  const lock = join(dir, `owner.lock.${process.pid}`);
  let acquired = false;
  for (let attempt = 0; attempt < 20 && !acquired; attempt++) {
    try {
      await mkdir(lock);
      acquired = true;
    } catch {
      // Contended or stale. Break holders that are demonstrably dead —
      // identity comes from the directory name, no file reads needed.
      const { readdir } = await import("node:fs/promises");
      const locks = await readdir(dir).catch(() => [] as string[]);
      let liveHolder = false;
      for (const entry of locks) {
        if (!entry.startsWith("owner.lock.")) continue;
        const holderPid = Number(entry.slice("owner.lock.".length));
        if (pidAlive(holderPid)) {
          liveHolder = true;
        } else {
          await rm(join(dir, entry), { recursive: true, force: true }).catch(() => undefined);
        }
      }
      if (!liveHolder) continue; // broken or never existed — retry mkdir at once
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  if (!acquired) return null; // conservative refusal — a live contender owns the moment
  try {
    return await fn();
  } finally {
    await rm(lock, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Claim ownership of a spec dir for this process. Returns the leaseId when
 * ownership is ours (fresh claim or successful takeover), or null when a
 * LIVE FOREIGN process already owns it — explicit non-takeover, the caller
 * must not attach control bridges.
 *
 * Takeover rules (evaluated inside the mkdir mutex):
 * - no claim / corrupt claim → claim
 * - claim names our own pid → refresh (re-adoption within one process)
 * - claim names a dead pid → lease expired, take over
 * - claim names a live foreign pid → refused (null) */
export async function claimDetachedOwnership(dir: string): Promise<string | null> {
  return withClaimMutex(dir, async () => {
    const existing = await readOwnerClaim(dir);
    if (existing && existing.pid !== process.pid && pidAlive(existing.pid)) {
      return null; // live foreign owner — explicit non-takeover
    }
    const leaseId = randomUUID();
    await installClaim(dir, {
      pid: process.pid,
      leaseId,
      claimedAt: Date.now(),
    });
    return leaseId;
  });
}

/** Fencing check every control write must pass: the claim on disk still
 * names this lease. Once false, the owner is expired or replaced — steer
 * and delivery must stop, never write. */
export async function verifyDetachedOwnership(dir: string, leaseId: string): Promise<boolean> {
  const current = await readOwnerClaim(dir);
  return current !== null && current.leaseId === leaseId;
}

/** Release ownership if (and only if) the claim is still ours. Best-effort:
 * a missing or foreign claim needs no action. */
export async function releaseDetachedOwnership(dir: string, leaseId: string): Promise<void> {
  const current = await readOwnerClaim(dir);
  if (!current || current.leaseId !== leaseId) return;
  try {
    const { unlink } = await import("node:fs/promises");
    await unlink(ownerPath(dir));
  } catch {
    /* already gone — release is idempotent */
  }
}
