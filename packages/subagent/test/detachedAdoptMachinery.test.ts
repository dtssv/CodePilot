// Restart adoption reconciliation machinery, proven at file/pid level with
// no child process reconstruction: terminal-shape delivery exactly-once,
// usage-hook fencing, crash recording, parentage filtering, and recycled-pid
// fencing. The live-child reattach path through the real protocol CLI stays
// in the core suite as integration evidence.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { adoptDetachedSubagents } from "@codepilot/subagent/detachedAdopt.js";
import { verifyDetachedChildProcess } from "@codepilot/subagent/detachedSpawn.js";
import { BackgroundSubagentRegistry } from "@codepilot/subagent/subagentJobs.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function specDir(stateDir: string, sessionId: string): string {
  return join(stateDir, "detached", sessionId);
}

function writeSpecFixture(stateDir: string, sessionId: string, parentSessionId: string): string {
  const dir = specDir(stateDir, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "spec.json"),
    JSON.stringify({
      version: 1,
      cwd: stateDir,
      objective: "adopted probe",
      permissions: { mode: "auto", rules: [] },
      sandbox: { mode: "off" },
      deliveryRoots: [],
      sessionId,
      parentSessionId,
      ownerId: sessionId,
      depth: 1,
      isolation: "none",
      context: "fresh",
      omitMemory: false,
    }),
  );
  return dir;
}

function stateRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-adopt-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("adoptDetachedSubagents machinery", () => {
  it("delivers a restart-window completion exactly once", async () => {
    const state = stateRoot();
    const dir = writeSpecFixture(state, "sub_finished", "parent_a");
    writeFileSync(
      join(dir, "result.json"),
      JSON.stringify({
        sessionId: "sub_finished",
        outcome: "completed",
        conclusion: "finished while daemon down",
        finishedAt: Date.now(),
      }),
    );
    const deliveries: Array<{
      sessionId: string;
      summary: string;
      ok: boolean;
    }> = [];
    const registry = new BackgroundSubagentRegistry();
    const deliver = (m: { sessionId: string; summary: string; ok: boolean }) => deliveries.push(m);

    const first = await adoptDetachedSubagents({
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver,
    });
    expect(first).toBe(1);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.summary).toContain("finished while daemon down");
    expect(deliveries[0]!.ok).toBe(true);

    // Second adoption (next restart) must not redeliver.
    deliveries.length = 0;
    await adoptDetachedSubagents({
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver,
    });
    expect(deliveries).toHaveLength(0);
  });

  it("restart-window completion usage reaches the onUsage hook exactly once", async () => {
    const state = stateRoot();
    const dir = writeSpecFixture(state, "sub_fin_usage", "parent_a");
    writeFileSync(
      join(dir, "result.json"),
      JSON.stringify({
        sessionId: "sub_fin_usage",
        outcome: "completed",
        conclusion: "spent while daemon down",
        usage: { inputTokens: 4200, outputTokens: 900 },
        finishedAt: Date.now(),
      }),
    );
    const registry = new BackgroundSubagentRegistry();
    const usageCalls: Array<{
      sessionId: string;
      usage: { input: number; output: number };
    }> = [];
    const args = {
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver: () => undefined,
      onUsage: (info: { sessionId: string; usage: { input: number; output: number } }) => usageCalls.push(info),
    };

    await adoptDetachedSubagents(args);
    expect(usageCalls).toHaveLength(1);
    expect(usageCalls[0]!.sessionId).toBe("sub_fin_usage");
    expect(usageCalls[0]!.usage.input).toBe(4200);
    expect(usageCalls[0]!.usage.output).toBe(900);

    // Next restart: the delivered marker fences re-emission.
    usageCalls.length = 0;
    await adoptDetachedSubagents(args);
    expect(usageCalls).toHaveLength(0);
  });

  it("records a dispatch crash when the spec exists and spawn.json does not", async () => {
    const state = stateRoot();
    writeSpecFixture(state, "sub_unspawned", "parent_a");
    const deliveries: Array<{
      sessionId: string;
      ok: boolean;
      summary: string;
    }> = [];
    const registry = new BackgroundSubagentRegistry();
    const count = await adoptDetachedSubagents({
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver: (m) => deliveries.push(m),
    });
    expect(count).toBe(1);
    expect(deliveries[0]!.ok).toBe(false);
    expect(deliveries[0]!.sessionId).toBe("sub_unspawned");
    deliveries.length = 0;
    await adoptDetachedSubagents({
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver: (m) => deliveries.push(m),
    });
    expect(deliveries).toHaveLength(0);
  });

  it("records a crash for dead pid without result, once", async () => {
    const state = stateRoot();
    const dir = writeSpecFixture(state, "sub_crashed", "parent_a");
    // pid 2^22-ish is almost certainly not a live process here; pick a pid
    // that cannot be ours: use a definitely-dead one by spawning+reaping.
    writeFileSync(join(dir, "spawn.json"), JSON.stringify({ pid: 999983, startedAt: Date.now() }));
    const deliveries: Array<{ sessionId: string; ok: boolean }> = [];
    const registry = new BackgroundSubagentRegistry();
    const count = await adoptDetachedSubagents({
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver: (m) => deliveries.push(m),
    });
    expect(count).toBe(1);
    expect(deliveries[0]!.ok).toBe(false);
    expect(deliveries[0]!.sessionId).toBe("sub_crashed");
  });

  it("ignores entries parented to other sessions", async () => {
    const state = stateRoot();
    writeSpecFixture(state, "sub_other", "parent_b");
    const deliveries: unknown[] = [];
    const registry = new BackgroundSubagentRegistry();
    const count = await adoptDetachedSubagents({
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver: (m) => deliveries.push(m),
    });
    expect(count).toBe(0);
    expect(deliveries).toHaveLength(0);
  });

  it("never adopts or kills a recycled pid owned by a foreign process", async () => {
    const state = stateRoot();
    const dir = writeSpecFixture(state, "sub_decoy", "parent_a");
    // A live foreign process standing at the pid our dead child once held.
    const decoy = spawn("sleep", ["30"], { stdio: "ignore" });
    cleanups.push(() => {
      try {
        decoy.kill();
      } catch {
        /* reaped */
      }
    });
    expect(decoy.pid).toBeGreaterThan(0);
    writeFileSync(join(dir, "spawn.json"), JSON.stringify({ pid: decoy.pid, startedAt: Date.now() }));

    const deliveries: Array<{ sessionId: string; ok: boolean }> = [];
    const registry = new BackgroundSubagentRegistry();
    const count = await adoptDetachedSubagents({
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver: (m) => deliveries.push(m),
    });
    // Not reattached (no attestation), not crash-recorded (alive — the entry
    // waits for a later scan), nothing delivered.
    expect(count).toBe(0);
    expect(deliveries).toHaveLength(0);
    expect(registry.list()).toHaveLength(0);
    expect(await verifyDetachedChildProcess(decoy.pid!, join(dir, "spec.json"))).toBe(false);
    decoy.kill();
  }, 15_000);
});
