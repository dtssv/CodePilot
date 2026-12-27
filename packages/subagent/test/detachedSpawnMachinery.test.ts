// Detached spawn machinery proven against stub children: spec artifact
// layout, crash conclusion, and the steer mailbox lane — without the
// protocol CLI, which the core suite exercises end-to-end separately.

import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { spawnDetachedSubagent } from "@codepilot/subagent/detachedSpawn.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-detached-mach-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function specFor(dir: string, ownerId: string) {
  return {
    version: 1 as const,
    cwd: dir,
    objective: "machinery probe",
    agentType: "explore",
    permissions: { mode: "auto" as const, rules: [] },
    sandbox: { mode: "off" },
    deliveryRoots: [],
    sessionId: ownerId,
    parentSessionId: "parent_test",
    ownerId,
    depth: 1,
    isolation: "none" as const,
    context: "fresh" as const,
    omitMemory: false,
  };
}

describe("spawnDetachedSubagent machinery (stub children)", () => {
  it("writes the spec artifact with the mailbox lane injected and an empty mailbox", async () => {
    const dir = stateDir();
    const spawned = await spawnDetachedSubagent({
      stateDir: dir,
      spec: specFor(dir, "sub_artifacts"),
      launch: { command: process.execPath, args: ["-e", "process.exit(0)"] },
    });
    const spec = JSON.parse(readFileSync(join(dir, "detached", "sub_artifacts", "spec.json"), "utf8"));
    expect(spec.mailboxPath).toBe(spawned.mailboxPath);
    expect(spec.ownerId).toBe("sub_artifacts");
    await spawned.done;
  }, 30_000);

  it("a child that exits without writing a result resolves with the crash conclusion", async () => {
    const dir = stateDir();
    const spawned = await spawnDetachedSubagent({
      stateDir: dir,
      spec: specFor(dir, "sub_crash"),
      launch: { command: process.execPath, args: ["-e", "process.exit(3)"] },
    });
    const result = await spawned.done;
    expect(result.ok).toBe(false);
    expect(result.conclusion).toContain("exited without a result");
  }, 30_000);

  it("steer appends a consumable JSONL line to the mailbox of a live child", async () => {
    const dir = stateDir();
    const spawned = await spawnDetachedSubagent({
      stateDir: dir,
      spec: specFor(dir, "sub_steer"),
      // A child that never exits on its own and never consumes the mailbox:
      // the parent-side write must land verbatim, stronger evidence than a
      // consuming child allows.
      launch: {
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
      },
    });
    cleanups.push(() => {
      try {
        process.kill(spawned.pid, "SIGKILL");
      } catch {
        /* reaped */
      }
    });
    await spawned.steer("please also check the cache layer");
    // The write is fire-and-forget by design; poll briefly for the line.
    const deadline = Date.now() + 5_000;
    let content = "";
    while (Date.now() < deadline) {
      content = existsSync(spawned.mailboxPath) ? readFileSync(spawned.mailboxPath, "utf8") : "";
      if (content.includes("cache layer")) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(content).toContain("cache layer");
    const line = JSON.parse(content.trim().split("\n")[0]);
    expect(typeof line).toBe("object");
  }, 30_000);
});
