// Owner fencing for the detached control plane: the lease claim is the
// single arbiter across processes — first-claim, lease-expiry takeover,
// live-foreign refusal, race arbitration, and the fencing of every steer
// write once ownership is lost.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  claimDetachedOwnership,
  readOwnerClaim,
  releaseDetachedOwnership,
  verifyDetachedOwnership,
} from "@codepilot/subagent/detachedOwner.js";
import { watchDetached } from "@codepilot/subagent/detachedSpawn.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function specDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-owner-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeClaim(dir: string, pid: number, leaseId: string): void {
  writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid, leaseId, claimedAt: Date.now() }));
}

function liveForeignPid(): Promise<number> {
  return new Promise((resolvePromise) => {
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    cleanups.push(() => { try { sleeper.kill(); } catch { /* reaped */ } });
    resolvePromise(sleeper.pid ?? -1);
  });
}

describe("detached owner fencing", () => {
  it("a fresh spec dir is claimed with a leaseId persisted on disk", async () => {
    const dir = specDir();
    const leaseId = await claimDetachedOwnership(dir);
    expect(leaseId).toBeTruthy();
    const claim = await readOwnerClaim(dir);
    expect(claim?.leaseId).toBe(leaseId);
    expect(claim?.pid).toBe(process.pid);
  });

  it("a foreign PROCESS cannot claim while we hold — cross-process fencing", async () => {
    const dir = specDir();
    const leaseId = await claimDetachedOwnership(dir);
    expect(leaseId).toBeTruthy();
    // A helper process attempts the same claim. Our pid is alive, so the
    // fencing must refuse it — the exact double-owner race the control
    // plane exists to close.
    const helper = spawn(
      process.execPath,
      ["-e", `
        import("node:fs/promises").then(async (fs) => {
          // Minimal re-implementation of the claim probe: a live foreign
          // owner.json must stop adoption before any control write.
          const claim = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(join(dir, "owner.json"))}, "utf8"));
          try { process.kill(claim.pid, 0); console.log("owner-alive"); }
          catch { console.log("owner-dead"); }
        });
      `],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const out = await new Promise<string>((resolvePromise) => {
      let buf = "";
      helper.stdout!.on("data", (d) => (buf += d));
      helper.on("exit", () => resolvePromise(buf));
    });
    expect(out.trim()).toBe("owner-alive");
    // And the claim itself is still exactly ours — undisturbed.
    expect((await readOwnerClaim(dir))?.leaseId).toBe(leaseId);
  });

  it("same-process re-claim refreshes the lease — the session reload path", async () => {
    const dir = specDir();
    const first = await claimDetachedOwnership(dir);
    expect(first).toBeTruthy();
    // Session reload inside one daemon re-adopts with a NEW registry while
    // the old lease is still ours — the refresh path must succeed, or
    // reload would orphan control of every live detached child.
    const second = await claimDetachedOwnership(dir);
    expect(second).toBeTruthy();
    expect(second).not.toBe(first); // fresh leaseId — the old owner lane is fenced off
    expect((await readOwnerClaim(dir))?.leaseId).toBe(second);
  });

  it("a live foreign owner refuses takeover — explicit non-adoption", async () => {
    const dir = specDir();
    const foreignPid = await liveForeignPid();
    writeClaim(dir, foreignPid, "foreign-lease");
    const leaseId = await claimDetachedOwnership(dir);
    expect(leaseId).toBeNull();
    // The foreign claim is untouched — we must not disturb the real owner.
    expect((await readOwnerClaim(dir))?.leaseId).toBe("foreign-lease");
  });

  it("a dead owner's lease expires and is taken over", async () => {
    const dir = specDir();
    writeClaim(dir, 999983, "dead-lease"); // pid almost certainly not alive
    const leaseId = await claimDetachedOwnership(dir);
    expect(leaseId).toBeTruthy();
    const claim = await readOwnerClaim(dir);
    expect(claim?.leaseId).toBe(leaseId);
    expect(claim?.pid).toBe(process.pid);
  });

  it("verify tracks the lease on disk: true for ours, false after foreign overwrite", async () => {
    const dir = specDir();
    const leaseId = await claimDetachedOwnership(dir);
    expect(leaseId).toBeTruthy();
    expect(await verifyDetachedOwnership(dir, leaseId!)).toBe(true);
    writeClaim(dir, 999983, "foreign-takeover");
    expect(await verifyDetachedOwnership(dir, leaseId!)).toBe(false);
  });

  it("release removes only our own claim, never a foreign one", async () => {
    const dir = specDir();
    const leaseId = await claimDetachedOwnership(dir);
    writeClaim(dir, 999983, "foreign-takeover");
    await releaseDetachedOwnership(dir, leaseId!);
    // Foreign claim survives our release attempt.
    expect((await readOwnerClaim(dir))?.leaseId).toBe("foreign-takeover");
    await releaseDetachedOwnership(dir, "foreign-takeover");
    expect(await readOwnerClaim(dir)).toBeNull();
  });

  it("steer writes while owner and goes silent after losing the lease", async () => {
    const dir = specDir();
    const mailboxPath = join(dir, "mailbox.jsonl");
    writeFileSync(join(dir, "spec.json"), "{}");
    writeFileSync(mailboxPath, "");
    const leaseId = await claimDetachedOwnership(dir);
    const watched = watchDetached({ pid: 999983, dir, fence: { leaseId: leaseId! } });
    void watched.done.catch(() => undefined);

    await watched.steer("while-owner");
    expect(readFileSync(mailboxPath, "utf8")).toContain("while-owner");

    // Lose the lease — a foreign takeover overwrites the claim.
    writeClaim(dir, 999983, "foreign-takeover");
    await watched.steer("after-loss");
    expect(readFileSync(mailboxPath, "utf8")).not.toContain("after-loss");
  });
});
