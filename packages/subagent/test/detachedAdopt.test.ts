// Restart adoption integration through the real protocol CLI: a LIVE child
// whose control bridges reattach after a daemon restart completes through
// the standard registry channel. The terminal-shape machinery (exactly-once
// delivery, usage fencing, crash recording, parentage and recycled-pid
// fencing) is proven at file level in the subagent leaf suite.

import { getUserConfigPath } from "@codepilot/platform/configPaths.js";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { killAndWait, removeTempTree } from "./tempTree.js";

import { adoptDetachedSubagents } from "../src/detachedAdopt.js";
import { spawnDetachedSubagent } from "../src/detachedSpawn.js";
import { BackgroundSubagentRegistry } from "../src/subagentJobs.js";

const CLI = resolve(__dirname, "../../protocol/dist/cli.js");
const haveCli = existsSync(CLI);

const cleanups: Array<() => void | Promise<void>> = [];
afterAll(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function onCleanup(fn: () => void | Promise<void>): void {
  cleanups.push(fn);
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function createGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function specDir(stateDir: string, sessionId: string): string {
  return join(stateDir, "detached", sessionId);
}

function _writeSpecFixture(stateDir: string, sessionId: string, parentSessionId: string): string {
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
  onCleanup(() => removeTempTree(dir));
  return dir;
}

describe("adoptDetachedSubagents", () => {
  it.skipIf(!haveCli)(
    "reattaches a live child and its completion flows through the registry",
    async () => {
      const gate = createGate();
      const fake = await fakeOpenAi("reattached completion observed", gate.promise);
      onCleanup(() => closeServer(fake.server));
      const state = stateRoot();
      mkdirSync(join(getUserConfigPath(), ".."), { recursive: true });
      writeFileSync(
        getUserConfigPath(),
        JSON.stringify({
          provider: "openai",
          model: "gpt-5",
          baseURL: fake.url,
          apiKey: "x",
          sandbox: { mode: "off" },
        }),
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
      onCleanup(async () => {
        gate.release();
        await killAndWait(spawned.pid);
      });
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
      const settledPromise = new Promise<{ summary?: string; status: string }>((resolve) => {
        registry.onCompletion((meta) => {
          if (meta.sessionId === "sub_live") resolve(meta);
        });
      });
      gate.release();
      const settled = await settledPromise;
      expect(settled.status).toBe("ok");
      expect(settled.summary).toContain("reattached completion observed");
    },
    60_000,
  );

  it.skipIf(!haveCli)(
    "adopted completion usage reaches the onUsage hook exactly once",
    async () => {
      const gate = createGate();
      const fake = await fakeOpenAi("usage probe done", gate.promise);
      onCleanup(() => closeServer(fake.server));
      const state = stateRoot();
      mkdirSync(join(getUserConfigPath(), ".."), { recursive: true });
      writeFileSync(
        getUserConfigPath(),
        JSON.stringify({
          provider: "openai",
          model: "gpt-5",
          baseURL: fake.url,
          apiKey: "x",
          sandbox: { mode: "off" },
        }),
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
      onCleanup(async () => {
        gate.release();
        await killAndWait(spawned.pid);
      });

      const registry = new BackgroundSubagentRegistry();
      const usageCalls: Array<{
        sessionId: string;
        usage: { input: number; output: number };
      }> = [];
      await adoptDetachedSubagents({
        stateDir: state,
        parentSessionId: "parent_a",
        registry,
        deliver: () => undefined,
        onUsage: (info) => usageCalls.push(info),
      });
      const completed = new Promise<void>((resolve) => {
        registry.onCompletion((meta) => {
          if (meta.sessionId === "sub_usage") resolve();
        });
      });
      gate.release();
      await completed;
      expect(usageCalls).toHaveLength(1);
      expect(usageCalls[0]!.sessionId).toBe("sub_usage");
      expect(usageCalls[0]!.usage.input).toBeGreaterThan(0);
    },
    60_000,
  );

  it.skipIf(!haveCli)(
    "skips adoption with attribution when another live daemon owns the child",
    async () => {
      const gate = createGate();
      const fake = await fakeOpenAi("should never be delivered here", gate.promise);
      onCleanup(() => closeServer(fake.server));
      const state = stateRoot();
      mkdirSync(join(getUserConfigPath(), ".."), { recursive: true });
      writeFileSync(
        getUserConfigPath(),
        JSON.stringify({
          provider: "openai",
          model: "gpt-5",
          baseURL: fake.url,
          apiKey: "x",
          sandbox: { mode: "off" },
        }),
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
      onCleanup(async () => {
        gate.release();
        await killAndWait(spawned.pid);
      });

      // A second live daemon owns this child: overwrite the claim with a live
      // foreign pid (a real sleeper stands in for the other daemon).
      const foreignDaemon = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      onCleanup(() => killAndWait(foreignDaemon.pid ?? -1));
      writeFileSync(
        join(state, "detached", "sub_foreign", "owner.json"),
        JSON.stringify({
          pid: foreignDaemon.pid,
          leaseId: "foreign-daemon-lease",
          claimedAt: Date.now(),
        }),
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
    },
    30_000,
  );
});

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function fakeOpenAi(answer: string, gate?: Promise<void>): Promise<{ server: Server; url: string }> {
  // Two-round choreography: the first response issues a tool call so the run
  // records a real step — a 0-tool-step run is a failure by the runner's own
  // outcome classification, which the detached result contract propagates.
  let calls = 0;
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      void (async () => {
        if (gate) await gate;
        if (res.writableEnded || res.destroyed) return;
        calls += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (calls === 1) {
          res.end(
            `${
              sse({
                id: "tool",
                object: "chat.completion.chunk",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: "tc_1",
                          type: "function",
                          function: { name: "ls", arguments: "{}" },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              }) +
              sse({
                id: "u",
                object: "chat.completion.chunk",
                choices: [],
                usage: { prompt_tokens: 100, completion_tokens: 20 },
              })
            }data: [DONE]\n\n`,
          );
        } else {
          res.end(
            `${
              sse({
                id: "final",
                object: "chat.completion.chunk",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: answer },
                    finish_reason: "stop",
                  },
                ],
              }) +
              sse({
                id: "u",
                object: "chat.completion.chunk",
                choices: [],
                usage: { prompt_tokens: 120, completion_tokens: 30 },
              })
            }data: [DONE]\n\n`,
          );
        }
      })().catch(() => undefined);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  return {
    server,
    url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`,
  };
}
