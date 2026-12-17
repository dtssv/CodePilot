// Restart adoption reconciliation: the three terminal shapes a daemon
// restart can find — a finished child whose completion must be delivered
// exactly once, a crashed child (dead pid, no result), and a LIVE child
// whose control bridges must reattach so it completes through the standard
// registry channel.

import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { adoptDetachedSubagents } from "@codepilot/subagent/detachedAdopt.js";
import { spawnDetachedSubagent, verifyDetachedChildProcess } from "@codepilot/subagent/detachedSpawn.js";
import { BackgroundSubagentRegistry } from "@codepilot/subagent/subagentJobs.js";

const CLI = resolve(__dirname, "../../protocol/dist/cli.js");
const haveCli = existsSync(CLI);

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

describe("adoptDetachedSubagents", () => {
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
    const deliveries: Array<{ sessionId: string; summary: string; ok: boolean }> = [];
    const registry = new BackgroundSubagentRegistry();
    const deliver = (m: { sessionId: string; summary: string; ok: boolean }) => deliveries.push(m);

    const first = await adoptDetachedSubagents({ stateDir: state, parentSessionId: "parent_a", registry, deliver });
    expect(first).toBe(1);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.summary).toContain("finished while daemon down");
    expect(deliveries[0]!.ok).toBe(true);

    // Second adoption (next restart) must not redeliver.
    deliveries.length = 0;
    await adoptDetachedSubagents({ stateDir: state, parentSessionId: "parent_a", registry, deliver });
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
    const usageCalls: Array<{ sessionId: string; usage: { input: number; output: number } }> = [];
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

  it("reattaches a live child and its completion flows through the registry", async () => {
    if (!haveCli) return;
    const fake = await fakeOpenAi("reattached completion observed");
    cleanups.push(() => fake.server.close());
    const state = stateRoot();
    mkdirSync(join(state, ".codepilot"), { recursive: true });
    writeFileSync(
      join(state, ".codepilot", "config.json"),
      JSON.stringify({ provider: "openai", model: "gpt-5", baseURL: fake.url, apiKey: "x", sandbox: { mode: "off" } }),
    );
    // Spawn for real — then simulate the daemon restart by abandoning the
    // first handle entirely and adopting from a cold scan.
    const spawned = await spawnDetachedSubagent({
      stateDir: state,
      spec: {
        version: 1,
        cwd: state,
        objective: "echo probe — answer briefly",
        agentType: "explore",
        permissions: { mode: "auto", rules: [] },
        sandbox: { mode: "off" },
        deliveryRoots: [],
        sessionId: "sub_live",
        parentSessionId: "parent_a",
        ownerId: "sub_live",
        depth: 1,
        isolation: "none",
        context: "fresh",
        omitMemory: false,
      },
      launch: { command: process.execPath, args: [CLI] },
    });
    expect(spawned.pid).toBeGreaterThan(0);
    void spawned.done.catch(() => undefined); // the abandoned handle settles silently

    const registry = new BackgroundSubagentRegistry();
    const deliveries: unknown[] = [];
    const adopted = await adoptDetachedSubagents({
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver: (m) => deliveries.push(m),
    });
    expect(adopted).toBe(1);
    expect(deliveries).toHaveLength(0); // live child — nothing to deliver yet

    // The reattached entry settles through the registry's completion channel
    // — the same one the daemon wires to parent notification.
    const entries = registry.list();
    expect(entries.find((e) => e.sessionId === "sub_live")).toBeTruthy();
    const settled = await new Promise<{ summary?: string; status: string }>((resolve) => {
      registry.onCompletion((meta) => {
        if (meta.sessionId === "sub_live") resolve(meta);
      });
    });
    expect(settled.status).toBe("ok");
    expect(settled.summary).toContain("reattached completion observed");
  }, 60_000);

  it("adopted completion usage reaches the onUsage hook exactly once", async () => {
    if (!haveCli) return;
    const fake = await fakeOpenAi("usage probe done");
    cleanups.push(() => fake.server.close());
    const state = stateRoot();
    mkdirSync(join(state, ".codepilot"), { recursive: true });
    writeFileSync(
      join(state, ".codepilot", "config.json"),
      JSON.stringify({ provider: "openai", model: "gpt-5", baseURL: fake.url, apiKey: "x", sandbox: { mode: "off" } }),
    );
    const spawned = await spawnDetachedSubagent({
      stateDir: state,
      spec: {
        version: 1,
        cwd: state,
        objective: "echo probe — answer briefly",
        agentType: "explore",
        permissions: { mode: "auto", rules: [] },
        sandbox: { mode: "off" },
        deliveryRoots: [],
        sessionId: "sub_usage",
        parentSessionId: "parent_a",
        ownerId: "sub_usage",
        depth: 1,
        isolation: "none",
        context: "fresh",
        omitMemory: false,
      },
      launch: { command: process.execPath, args: [CLI] },
    });
    void spawned.done.catch(() => undefined);

    const registry = new BackgroundSubagentRegistry();
    const usageCalls: Array<{ sessionId: string; usage: { input: number; output: number } }> = [];
    await adoptDetachedSubagents({
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver: () => undefined,
      onUsage: (info) => usageCalls.push(info),
    });
    await new Promise<void>((resolve) => {
      registry.onCompletion((meta) => {
        if (meta.sessionId === "sub_usage") resolve();
      });
    });
    expect(usageCalls).toHaveLength(1);
    expect(usageCalls[0]!.sessionId).toBe("sub_usage");
    expect(usageCalls[0]!.usage.input).toBeGreaterThan(0);
  }, 60_000);

  it("skips adoption with attribution when another live daemon owns the child", async () => {
    if (!haveCli) return;
    const fake = await fakeOpenAi("should never be delivered here");
    cleanups.push(() => fake.server.close());
    const state = stateRoot();
    mkdirSync(join(state, ".codepilot"), { recursive: true });
    writeFileSync(
      join(state, ".codepilot", "config.json"),
      JSON.stringify({ provider: "openai", model: "gpt-5", baseURL: fake.url, apiKey: "x", sandbox: { mode: "off" } }),
    );
    const spawned = await spawnDetachedSubagent({
      stateDir: state,
      spec: {
        version: 1,
        cwd: state,
        objective: "echo probe — answer briefly",
        agentType: "explore",
        permissions: { mode: "auto", rules: [] },
        sandbox: { mode: "off" },
        deliveryRoots: [],
        sessionId: "sub_foreign",
        parentSessionId: "parent_a",
        ownerId: "sub_foreign",
        depth: 1,
        isolation: "none",
        context: "fresh",
        omitMemory: false,
      },
      launch: { command: process.execPath, args: [CLI] },
    });
    void spawned.done.catch(() => undefined);

    // A second live daemon owns this child: overwrite the claim with a live
    // foreign pid (a real sleeper stands in for the other daemon).
    const foreignDaemon = spawn("sleep", ["30"], { stdio: "ignore" });
    cleanups.push(() => { try { foreignDaemon.kill(); } catch { /* reaped */ } });
    writeFileSync(
      join(state, "detached", "sub_foreign", "owner.json"),
      JSON.stringify({ pid: foreignDaemon.pid, leaseId: "foreign-daemon-lease", claimedAt: Date.now() }),
    );

    const registry = new BackgroundSubagentRegistry();
    const skips: Array<{ sessionId: string; reason: string }> = [];
    const adopted = await adoptDetachedSubagents({
      stateDir: state,
      parentSessionId: "parent_a",
      registry,
      deliver: () => undefined,
      onSkip: (info) => skips.push(info),
    });
    // Explicit non-takeover: not adopted, not registered, and the skip is
    // attributed — never silent.
    expect(adopted).toBe(0);
    expect(registry.list()).toHaveLength(0);
    expect(skips).toHaveLength(1);
    expect(skips[0]!.sessionId).toBe("sub_foreign");
    expect(skips[0]!.reason).toContain("another live daemon");
    spawned.kill();
  }, 30_000);

  it("never adopts or kills a recycled pid owned by a foreign process", async () => {
    const state = stateRoot();
    const dir = writeSpecFixture(state, "sub_decoy", "parent_a");
    // A live foreign process standing at the pid our dead child once held.
    const decoy = spawn("sleep", ["30"], { stdio: "ignore" });
    cleanups.push(() => { try { decoy.kill(); } catch { /* reaped */ } });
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

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function fakeOpenAi(answer: string): Promise<{ server: Server; url: string }> {
  // Two-round choreography: the first response issues a tool call so the run
  // records a real step — a 0-tool-step run is a failure by the runner's own
  // outcome classification, which the detached result contract propagates.
  let calls = 0;
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      calls += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (calls === 1) {
        res.end(
          sse({
            id: "tool",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [{ index: 0, id: "tc_1", type: "function", function: { name: "ls", arguments: "{}" } }],
                },
                finish_reason: "tool_calls",
              },
            ],
          }) + sse({
            id: "u",
            object: "chat.completion.chunk",
            choices: [],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }) + "data: [DONE]\n\n",
        );
      } else {
        res.end(
          sse({
            id: "final",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: "stop" }],
          }) + sse({
            id: "u",
            object: "chat.completion.chunk",
            choices: [],
            usage: { prompt_tokens: 120, completion_tokens: 30 },
          }) + "data: [DONE]\n\n",
        );
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  return { server, url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1` };
}
