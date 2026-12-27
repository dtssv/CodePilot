// Daemon replacement kills the engine without running its exit hook.
// The next engine must stop bash trees whose owner process is gone, and
// must leave a tree alone when the recorded pid has been reused.

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { killBashProcessTree } from "../src/bashKillTree.js";
import { reapOrphanedBashProcesses } from "@codepilot/tools/bashProcessLedger.js";

const children: number[] = [];

afterEach(() => {
  for (const pid of children.splice(0)) {
    killBashProcessTree(pid, "SIGKILL");
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(pred: () => boolean, ms = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

function spawnSleeper(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  child.unref();
  if (!child.pid) throw new Error("sleeper has no pid");
  children.push(child.pid);
  return child.pid;
}

function writeLedger(pid: number, ownerPid: number, startedAt: string): void {
  const dir = join(homedir(), ".codepilot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bash-processes.json"), JSON.stringify({ processes: [{ pid, ownerPid, startedAt }] }));
}

describe("bash orphan reap", () => {
  it("stops a recorded tree whose owner process is gone", async () => {
    const pid = spawnSleeper();
    writeLedger(pid, 999_999_991, new Date().toISOString());
    const signaled = await reapOrphanedBashProcesses();
    expect(signaled).toBeGreaterThanOrEqual(1);
    await waitUntil(() => !alive(pid));
    expect(alive(pid)).toBe(false);
  });

  it("leaves a live pid alone when its creation time does not match the record", async () => {
    const pid = spawnSleeper();
    writeLedger(pid, 999_999_992, "2000-01-01T00:00:00.000Z");
    await reapOrphanedBashProcesses();
    expect(alive(pid)).toBe(true);
  });

  it("kills a shell tree rather than only the direct child", async () => {
    const parent = spawn(
      process.execPath,
      [
        "-e",
        "const {spawn}=require('child_process'); const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); process.stdout.write(String(c.pid)); setInterval(()=>{},1000);",
      ],
      {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        detached: process.platform !== "win32",
      },
    );
    if (!parent.pid) throw new Error("parent has no pid");
    children.push(parent.pid);
    const grandchild = await new Promise<number>((resolve, reject) => {
      let buf = "";
      parent.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const pid = Number(buf.trim());
        if (pid > 0) resolve(pid);
      });
      parent.once("error", reject);
      setTimeout(() => reject(new Error("grandchild pid timeout")), 4000);
    });
    children.push(grandchild);
    killBashProcessTree(parent.pid, "SIGKILL", parent);
    await waitUntil(() => !alive(parent.pid!) && !alive(grandchild));
    expect(alive(grandchild)).toBe(false);
  });
});
