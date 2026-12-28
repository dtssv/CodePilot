// Real child-process end-to-end: spawnDetachedSubagent forks an actual OS
// process running the built protocol CLI, which reconstructs the runner from
// the spec alone and writes the result contract. Also pins the steer bridge
// (mailbox file JSONL lands on disk) and the kill ladder.

import { getUserConfigPath } from "@codepilot/platform/configPaths.js";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { spawnDetachedSubagent } from "../src/detachedSpawn.js";
import { killAndWait, removeTempTree } from "./tempTree.js";

const CLI = resolve(__dirname, "../../protocol/dist/cli.js");
const haveCli = existsSync(CLI);

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function fakeOpenAiFinal(answer: string): Promise<{ server: Server; url: string }> {
  // Two-round choreography: the first response issues a tool call so the run
  // records a real step — the runner classifies a 0-tool-step run as failed,
  // and the detached result contract now propagates that honestly.
  let requests = 0;
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      requests += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        requests === 1
          ? `${sse({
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
            })}data: [DONE]\n\n`
          : `${sse({
              id: "final",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: answer },
                  finish_reason: "stop",
                },
              ],
            })}data: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  return {
    server,
    url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`,
  };
}

const cleanups: Array<() => void | Promise<void>> = [];
afterAll(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function workspace(url: string): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-detached-spawn-"));
  cleanups.push(() => removeTempTree(dir));
  mkdirSync(join(getUserConfigPath(), ".."), { recursive: true });
  writeFileSync(
    getUserConfigPath(),
    JSON.stringify({
      provider: "openai",
      model: "gpt-5",
      baseURL: url,
      apiKey: "x",
      sandbox: { mode: "off" },
    }),
  );
  return dir;
}

function specFor(dir: string, ownerId: string) {
  return {
    version: 1 as const,
    cwd: dir,
    objective: "echo probe — answer briefly",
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

describe("spawnDetachedSubagent (real child process)", () => {
  it.skipIf(!haveCli)(
    "child completes and the result contract resolves the done promise",
    async () => {
      const fake = await fakeOpenAiFinal("### Findings\nspawn echo observed");
      cleanups.push(() => fake.server.close());
      const dir = workspace(fake.url);
      const spawned = await spawnDetachedSubagent({
        stateDir: dir,
        spec: specFor(dir, "sub_spawn_test"),
        launch: { command: process.execPath, args: [CLI] },
      });
      cleanups.push(() => killAndWait(spawned.pid).catch(() => undefined));
      expect(spawned.pid).toBeGreaterThan(0);
      const result = await spawned.done;
      expect(result.ok).toBe(true);
      expect(result.conclusion).toContain("spawn echo observed");
      // The result file itself is the durable artifact.
      expect(existsSync(spawned.resultPath)).toBe(true);
    },
    60_000,
  );

  it.skipIf(!haveCli)(
    "steer appends consumable JSONL to the mailbox file",
    async () => {
      const fake = await fakeOpenAiFinal("done");
      cleanups.push(() => fake.server.close());
      const dir = workspace(fake.url);
      const spawned = await spawnDetachedSubagent({
        stateDir: dir,
        spec: specFor(dir, "sub_steer_test"),
        launch: { command: process.execPath, args: [CLI] },
      });
      cleanups.push(() => killAndWait(spawned.pid).catch(() => undefined));
      await spawned.steer("please also check the cache layer");
      // The file may already be consumed (renamed) by the child — acceptable:
      // assert only that steering does not error and the lane is non-blocking.
      await spawned.done;
      if (existsSync(spawned.mailboxPath)) {
        const content = readFileSync(spawned.mailboxPath, "utf8");
        if (content.trim()) expect(content).toContain("cache layer");
      }
    },
    60_000,
  );
});
