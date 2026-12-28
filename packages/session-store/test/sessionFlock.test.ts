import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireSessionLock, liveSessionLockOwner, sessionLockPath, SessionLockedError } from "../src/sessionLock.js";

const ids: string[] = [];

afterEach(() => {
  for (const id of ids) {
    const p = sessionLockPath(id);
    if (existsSync(p)) rmSync(p, { force: true });
  }
  ids.length = 0;
});

function freshId(suffix: string): string {
  const id = `flock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${suffix}`;
  ids.push(id);
  mkdirSync(dirname(sessionLockPath(id)), { recursive: true });
  return id;
}

function holderScript(id: string): string {
  return `
    import { acquireSessionLock } from ${JSON.stringify(new URL("../dist/sessionLock.js", import.meta.url).href)};
    const lease = acquireSessionLock(${JSON.stringify(id)});
    process.stdout.write("held\\n");
    setInterval(() => {}, 1000);
    process.on("SIGTERM", () => { lease.release(); process.exit(0); });
  `;
}

async function waitFor(child: ReturnType<typeof spawn>, text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("holder did not start")), 5000);
    child.stdout?.on("data", (chunk) => {
      if (String(chunk).includes(text)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on("data", (chunk) => {
      clearTimeout(timer);
      reject(new Error(String(chunk)));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`holder exited ${code}`));
    });
    if (child.exitCode !== null) {
      clearTimeout(timer);
      reject(new Error(`holder exited ${child.exitCode}`));
    }
  });
}

describe("kernel session lock", () => {
  it("refuses a second process while the holder is alive, including while paused", async () => {
    const id = freshId("contend");
    const child = spawn(process.execPath, ["--input-type=module", "-e", holderScript(id)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await waitFor(child, "held");
      expect(() => acquireSessionLock(id)).toThrow(SessionLockedError);
      if (process.platform !== "win32") {
        // Kernel locks survive SIGSTOP regardless of any heartbeat (Windows
        // has no SIGSTOP for a child process).
        child.kill("SIGSTOP");
        expect(() => acquireSessionLock(id)).toThrow(SessionLockedError);
        expect(liveSessionLockOwner(id)?.pid).toBe(child.pid);
        child.kill("SIGCONT");
      }
    } finally {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.on("exit", resolve));
    }
    const lease = acquireSessionLock(id);
    expect(lease.owner.pid).toBe(process.pid);
    lease.release();
  });

  it("releases the lock when the holder is killed", async () => {
    const id = freshId("kill");
    const child = spawn(process.execPath, ["--input-type=module", "-e", holderScript(id)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitFor(child, "held");
    child.kill("SIGKILL");
    await new Promise((resolve) => child.on("exit", resolve));
    const lease = acquireSessionLock(id);
    lease.release();
  });

  it("takes a leftover kernel record whose pid was reused and whose lock is free", () => {
    const id = freshId("reuse");
    writeFileSync(
      sessionLockPath(id),
      JSON.stringify({
        pid: process.pid,
        acquiredAt: Date.now(),
        lockKind: "kernel",
        leaseId: "stale",
      }),
    );
    const lease = acquireSessionLock(id);
    expect(lease.owner.pid).toBe(process.pid);
    expect(lease.owner.leaseId).not.toBe("stale");
    lease.release();
  });

  it("does not take a session whose older-format owner pid is still alive", () => {
    const id = freshId("legacy");
    writeFileSync(
      sessionLockPath(id),
      JSON.stringify({
        pid: process.ppid,
        acquiredAt: Date.now(),
        heartbeatAt: Date.now(),
      }),
    );
    expect(() => acquireSessionLock(id)).toThrow(SessionLockedError);
  });

  it("upgrades an existing loose-permission lock file to owner-only when writing the owner", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const id = freshId("mode");
    const path = sessionLockPath(id);
    writeFileSync(path, JSON.stringify({ pid: 999_999, acquiredAt: Date.now(), lockKind: "kernel" }));
    chmodSync(path, 0o644);
    expect(statSync(path).mode & 0o777).toBe(0o644);
    const lease = acquireSessionLock(id);
    try {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      lease.release();
    }
  });
});

describe("flock addon runtimes", () => {
  it("loads under the current Node runtime", () => {
    const id = freshId("node");
    const lease = acquireSessionLock(id);
    lease.release();
  });

  it("loads under Electron as node when Electron is installed on this host", (ctx) => {
    const electron = new URL("../../../node_modules/.pnpm/electron@38.8.6/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron", import.meta.url);
    const bin = electron.pathname;
    if (!existsSync(bin)) ctx.skip();
    const id = freshId("electron");
    const script = `
      import { acquireSessionLock } from ${JSON.stringify(new URL("../dist/sessionLock.js", import.meta.url).href)};
      const lease = acquireSessionLock(${JSON.stringify(id)});
      lease.release();
      console.log("electron-lock-ok");
    `;
    const result = spawnSync(bin, ["-e", script], {
      encoding: "utf8",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("electron-lock-ok");
  });

  it("loads under bun when bun is on PATH", (ctx) => {
    const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
    if (bun.status !== 0) ctx.skip();
    const id = freshId("bun");
    const script = `
      import { acquireSessionLock } from ${JSON.stringify(new URL("../dist/sessionLock.js", import.meta.url).href)};
      const lease = acquireSessionLock(${JSON.stringify(id)});
      lease.release();
      console.log("bun-lock-ok");
    `;
    const result = spawnSync("bun", ["-e", script], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("bun-lock-ok");
  });
});
