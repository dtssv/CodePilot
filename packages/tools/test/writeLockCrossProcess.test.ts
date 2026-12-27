import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { acquireCrossProcessWriteLock, __resetCrossProcessWriteLocksForTests, WRITE_LOCK_TTL_MS } from "../src/writeLockCrossProcess.js";
import { createHash } from "node:crypto";
import { homedir } from "node:os";

function lockDirFor(absPath: string): string {
  const key = createHash("sha256").update(absPath).digest("hex").slice(0, 32);
  return join(homedir(), ".codepilot", "write-locks", `${key}.lock`);
}

afterEach(async () => {
  await __resetCrossProcessWriteLocksForTests();
});

describe("cross-process write lock", () => {
  it("acquires and releases cleanly; a second acquisition succeeds after release", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    const release = await acquireCrossProcessWriteLock(target);
    await release();
    const release2 = await acquireCrossProcessWriteLock(target, {
      timeoutMs: 2000,
    });
    await release2();
  });

  it("releasing twice is an idempotent no-op — the second release touches nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    const release = await acquireCrossProcessWriteLock(target);
    await release();
    await release();
    const release2 = await acquireCrossProcessWriteLock(target, {
      timeoutMs: 2000,
    });
    await release2();
  });

  it("blocks a second acquisition while held, then fails closed with attribution after the timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    const release = await acquireCrossProcessWriteLock(target);
    await expect(acquireCrossProcessWriteLock(target, { timeoutMs: 300 })).rejects.toThrow(/timed out/);
    await release();
  });

  it("reclaims a lock whose owner pid is dead", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    // Fabricate a lock owned by a pid that does not exist.
    const ld = lockDirFor(target);
    await mkdir(ld, { recursive: true });
    await writeFile(
      join(ld, "owner.json"),
      JSON.stringify({
        pid: 99999999,
        token: "dead",
        ts: Date.now(),
        path: target,
      }),
    );
    const release = await acquireCrossProcessWriteLock(target, {
      timeoutMs: 3000,
    });
    await release();
  });

  it("reclaims a lock older than the TTL even when the pid cannot be checked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    const ld = lockDirFor(target);
    await mkdir(ld, { recursive: true });
    // Owned by OUR OWN pid (alive) but ancient — TTL expiry must reclaim.
    await writeFile(
      join(ld, "owner.json"),
      JSON.stringify({
        pid: process.pid,
        token: "old",
        ts: Date.now() - WRITE_LOCK_TTL_MS - 1000,
        path: target,
      }),
    );
    const release = await acquireCrossProcessWriteLock(target, {
      timeoutMs: 3000,
    });
    await release();
  });

  it("reclaims a lock with a missing owner record (crashed mid-acquire)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    const ld = lockDirFor(target);
    await mkdir(ld, { recursive: true }); // no owner.json at all
    const release = await acquireCrossProcessWriteLock(target, {
      timeoutMs: 3000,
    });
    await release();
  });

  it("release does not remove a lock that was reclaimed and re-acquired by another owner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    const release = await acquireCrossProcessWriteLock(target);
    // Simulate steal: wipe and re-create with a different token.
    const ld = lockDirFor(target);
    await rm(ld, { recursive: true, force: true });
    await mkdir(ld, { recursive: true });
    await writeFile(
      join(ld, "owner.json"),
      JSON.stringify({
        pid: process.pid,
        token: "someone-else",
        ts: Date.now(),
        path: target,
      }),
    );
    await release(); // must NOT delete the stolen lock
    // The foreign lock still exists: acquisition by us times out quickly.
    await expect(acquireCrossProcessWriteLock(target, { timeoutMs: 300 })).rejects.toThrow(/timed out/);
  });

  it("mutual exclusion is real across an actual process boundary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    // Child holds the lock for ~1s via a raw node eval; parent must wait.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const {mkdirSync, writeFileSync} = require("node:fs");
       const ld = ${JSON.stringify(lockDirFor(target))};
       const {mkdir} = require("node:fs");
       try { mkdirSync(ld, {recursive: true}); } catch {}
       writeFileSync(require("path").join(ld, "owner.json"), JSON.stringify({pid: process.pid, token: "child", ts: Date.now(), path: "x"}));
       setTimeout(() => process.exit(0), 1200);`,
      ],
      { stdio: "ignore" },
    );
    await new Promise((r) => setTimeout(r, 300)); // let the child grab it
    const start = Date.now();
    const release = await acquireCrossProcessWriteLock(target, {
      timeoutMs: 5000,
    });
    const waited = Date.now() - start;
    await release();
    child.kill();
    // We acquired only after the child exited (pid death → stale reclaim).
    expect(waited).toBeGreaterThan(400);
  });

  it("a corrupt owner record is treated as a crashed acquisition and reclaimed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    const lockDir = lockDirFor(target);
    await mkdir(lockDir, { recursive: true });
    await writeFile(join(lockDir, "owner.json"), "{not json", "utf-8");
    const release = await acquireCrossProcessWriteLock(target, {
      timeoutMs: 2000,
    });
    await release();
  });

  it("a shape-invalid owner record (missing fields) is reclaimable too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    const lockDir = lockDirFor(target);
    await mkdir(lockDir, { recursive: true });
    await writeFile(join(lockDir, "owner.json"), JSON.stringify({ pid: "abc" }), "utf-8");
    const release = await acquireCrossProcessWriteLock(target, {
      timeoutMs: 2000,
    });
    await release();
  });

  it("release is idempotent — the second call is a no-op guard", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wlc-"));
    const target = join(dir, "file.txt");
    const release = await acquireCrossProcessWriteLock(target);
    await release();
    await release();
  });
});
