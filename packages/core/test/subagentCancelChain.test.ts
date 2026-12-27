// Cancellation propagation into sub-agent runs: an external abort must
// terminate the run promptly — including interrupting in-flight tool
// execution — not merely apply at the next loop checkpoint after the tool
// finishes on its own.

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createSubagentRunner } from "@codepilot/session/subagent/subagent.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { CodepilotConfig } from "../src/types.js";

const tempHome = process.env.HOME ?? tmpdir();

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function usageChunk(): object {
  return {
    id: "u",
    object: "chat.completion.chunk",
    choices: [],
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  };
}

/** The provider always answers with one more tool call — the run would loop
 * forever unless something external stops it. */
async function fakeOpenAiLoop(toolName: string): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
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
                      id: "tc_loop",
                      type: "function",
                      function: { name: toolName, arguments: "{}" },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }) + sse(usageChunk())
        }data: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}/v1` };
}

function configFor(url: string): CodepilotConfig {
  return {
    provider: "openai",
    baseURL: url,
    apiKey: "x",
    model: "claude-sonnet-4.5",
    smallModel: "claude-sonnet-4.5",
    turnRetries: 0,
  } as unknown as CodepilotConfig;
}

function registryWith(tool: { name: string; execute: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<{ content: string }> }): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    name: tool.name,
    description: "probe",
    inputSchema: z.object({}),
    permission: "read",
    execute: tool.execute as never,
  });
  return registry;
}

describe("sub-agent cancellation chain", () => {
  const dirs: string[] = [];
  const servers: Server[] = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeRunner(dir: string, url: string, registry: ToolRegistry) {
    return createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(url),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => registry,
    });
  }

  it("an already-aborted signal ends the run immediately", async () => {
    const dir = mkdtempSync(join(tempHome, "subcancel-preaborted-"));
    dirs.push(dir);
    const fake = await fakeOpenAiLoop("probe_noop");
    servers.push(fake.server);
    const runner = makeRunner(
      dir,
      fake.url,
      registryWith({
        name: "probe_noop",
        execute: async () => ({ content: "step" }),
      }),
    );
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    const result = await runner.run({
      objective: "never start",
      cwd: dir,
      ownerId: "sub_preaborted",
      signal: controller.signal,
    });
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(result.ok).toBe(false);
  }, 15_000);

  it("aborting mid-run terminates the loop promptly instead of running on", async () => {
    const dir = mkdtempSync(join(tempHome, "subcancel-midrun-"));
    dirs.push(dir);
    const fake = await fakeOpenAiLoop("probe_noop");
    servers.push(fake.server);
    const runner = makeRunner(
      dir,
      fake.url,
      registryWith({
        name: "probe_noop",
        execute: async () => ({ content: "step" }),
      }),
    );
    const controller = new AbortController();
    const started = Date.now();
    const promise = runner.run({
      objective: "loop until cancelled",
      cwd: dir,
      ownerId: "sub_midrun",
      signal: controller.signal,
    });
    // Let the loop get going, then cancel.
    setTimeout(() => controller.abort(), 1_500);
    const result = await promise;
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(10_000);
    expect(result.ok).toBe(false);
  }, 15_000);

  it("abort interrupts in-flight tool execution rather than waiting for it", async () => {
    const dir = mkdtempSync(join(tempHome, "subcancel-inflight-"));
    dirs.push(dir);
    const fake = await fakeOpenAiLoop("slow_tool");
    servers.push(fake.server);

    let toolSawSignal = false;
    let toolAborted = false;
    const registry = registryWith({
      name: "slow_tool",
      execute: async (_input, ctx) => {
        // A tool that honours the conventional ctx.signal contract: it either
        // finishes after 30s (never, in this test) or rejects early when the
        // signal fires — the same pattern bash/edit tools use internally.
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ content: "finished naturally" }), 30_000);
          const signal = ctx.signal;
          if (!signal) return;
          toolSawSignal = true;
          if (signal.aborted) {
            clearTimeout(timer);
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              toolAborted = true;
              clearTimeout(timer);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

    const runner = makeRunner(dir, fake.url, registry);
    const controller = new AbortController();
    const started = Date.now();
    const promise = runner.run({
      objective: "run the slow tool forever",
      cwd: dir,
      ownerId: "sub_inflight",
      signal: controller.signal,
    });
    // Wait long enough for the first provider roundtrip + tool start.
    setTimeout(() => controller.abort(), 2_500);
    const result = await promise;
    const elapsed = Date.now() - started;
    // Had the tool run its full 30s the run could not finish in this budget.
    expect(elapsed).toBeLessThan(12_000);
    expect(toolSawSignal).toBe(true);
    expect(toolAborted).toBe(true);
    expect(result.ok).toBe(false);
  }, 20_000);
});
