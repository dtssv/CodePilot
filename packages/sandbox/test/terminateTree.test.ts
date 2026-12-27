import { spawn, execFileSync } from "node:child_process";
import { vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, execFileSync: vi.fn() };
});
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { terminateTree } from "@codepilot/sandbox/terminateTree.js";

function spawnGroup(pidfile: string) {
  // detached: the child becomes a process-group leader, so negative-pid
  // signaling is what reaches grandchildren. The grandchild writes its own
  // pid so the test can assert group death — leader-only kills leave it
  // orphaned but alive.
  const child = spawn("sh", ["-c", `sleep 30 & echo $! > ${pidfile}; wait`], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return child;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("terminateTree", () => {
  it("kills the whole process group led by the target pid, grandchildren included", async () => {
    if (process.platform === "win32") return;
    const pidfile = join(mkdtempSync(join(tmpdir(), "cp-term-")), "grandchild.pid");
    const child = spawnGroup(pidfile);
    expect(child.pid).toBeTypeOf("number");
    await new Promise((r) => setTimeout(r, 250));
    const grandchildPid = Number(readFileSync(pidfile, "utf-8").trim());
    expect(grandchildPid).toBeGreaterThan(0);
    expect(alive(grandchildPid)).toBe(true);
    terminateTree(child.pid!, "SIGKILL");
    await new Promise((r) => setTimeout(r, 150));
    expect(alive(child.pid!)).toBe(false);
    expect(alive(grandchildPid)).toBe(false);
  });

  it("win32 routes through taskkill tree termination, collapsing the signal ladder", () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    try {
      vi.mocked(execFileSync).mockClear();
      terminateTree(4321, "SIGTERM");
      expect(execFileSync).toHaveBeenCalledWith("taskkill", ["/pid", "4321", "/T", "/F"], expect.objectContaining({ timeout: 10_000 }));
    } finally {
      if (original) Object.defineProperty(process, "platform", original);
    }
  });

  it("win32 taskkill failure propagates like the posix ESRCH throw", () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    try {
      vi.mocked(execFileSync).mockImplementation(() => {
        throw new Error("ERROR: The process not found.");
      });
      expect(() => terminateTree(9999, "SIGKILL")).toThrow();
    } finally {
      if (original) Object.defineProperty(process, "platform", original);
      vi.mocked(execFileSync).mockReset();
    }
  });

  it("throws or no-ops consistently with raw kill semantics for dead pids", () => {
    if (process.platform === "win32") return;
    expect(() => terminateTree(2_000_000_000, "SIGKILL")).toThrow();
  });
});
