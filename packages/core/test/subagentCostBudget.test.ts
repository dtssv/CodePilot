// Sub-agent cost ceiling: cumulative spend across one run (retries included)
// aborts the run at an agent-loop checkpoint once it crosses subagentMaxCostUSD.

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createSubagentRunner } from "../src/subagent/subagent.js";
import { ToolRegistry } from "../src/tools/types.js";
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
    usage: { prompt_tokens: 100_000, completion_tokens: 50_000 },
  };
}

async function fakeOpenAi(
  decide: (call: number) => "tool" | "final",
): Promise<{ server: Server; url: string; calls: () => number }> {
  let call = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      call += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (decide(call) === "tool") {
        res.end(
          sse({
            id: "tool",
            object: "chat.completion.chunk",
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{
                  index: 0,
                  id: `tc_${call}`,
                  type: "function",
                  function: { name: "probe_noop", arguments: "{}" },
                }],
              },
              finish_reason: "tool_calls",
            }],
          }) + sse(usageChunk()) + "data: [DONE]\n\n",
        );
      } else {
        res.end(
          sse({
            id: "final",
            object: "chat.completion.chunk",
            choices: [{
              index: 0,
              delta: { role: "assistant", content: "### Findings\ndone" },
              finish_reason: "stop",
            }],
          }) + sse(usageChunk()) + "data: [DONE]\n\n",
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}/v1`, calls: () => call };
}

function configFor(url: string, extra: Partial<CodepilotConfig> = {}): CodepilotConfig {
  return {
    provider: "openai",
    baseURL: url,
    apiKey: "x",
    // Priced in the bundled cost catalog so estimation is real.
    model: "claude-sonnet-4.5",
    smallModel: "claude-sonnet-4.5",
    turnRetries: 0,
    ...extra,
  } as unknown as CodepilotConfig;
}

function probeRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    name: "probe_noop",
    description: "noop step probe",
    inputSchema: z.object({}),
    permission: "read",
    execute: async () => ({ content: "step done" }),
  });
  return registry;
}

describe("sub-agent cost budget", () => {
  const dirs: string[] = [];
  const servers: Server[] = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("aborts the run once cumulative spend crosses the ceiling", async () => {
    const dir = mkdtempSync(join(tempHome, "subcost-"));
    dirs.push(dir);
    // Would loop forever without the ceiling: each roundtrip costs ~$1.05 at
    // sonnet prices (100k in @ $3 + 50k out @ $15, long-context band exempt).
    const fake = await fakeOpenAi(() => "tool");
    servers.push(fake.server);
    const runner = createSubagentRunner({
      cwd: dir,
      config: configFor(fake.url, { subagentMaxCostUSD: 2 }),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
    });
    const result = await runner.run({ objective: "loop forever", cwd: dir, ownerId: "sub_cost" });
    expect(result.ok).toBe(false);
    expect(result.conclusion).toContain("cost budget exceeded");
    expect(result.conclusion).toContain("$2");
    // The ceiling stops the run early — nowhere near the unbounded loop.
    expect(fake.calls()).toBeLessThan(8);
  }, 15_000);

  it("an uncapped run never sees the budget annotation", async () => {
    const dir = mkdtempSync(join(tempHome, "subcost-ok-"));
    dirs.push(dir);
    const fake = await fakeOpenAi((call) => (call > 2 ? "final" : "tool"));
    servers.push(fake.server);
    const runner = createSubagentRunner({
      cwd: dir,
      config: configFor(fake.url),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
    });
    const result = await runner.run({ objective: "short task", cwd: dir, ownerId: "sub_uncapped" });
    expect(result.ok).toBe(true);
    expect(result.conclusion).not.toContain("cost budget exceeded");
  }, 15_000);

  it("a generous ceiling does not interrupt a normal run", async () => {
    const dir = mkdtempSync(join(tempHome, "subcost-big-"));
    dirs.push(dir);
    const fake = await fakeOpenAi((call) => (call > 2 ? "final" : "tool"));
    servers.push(fake.server);
    const runner = createSubagentRunner({
      cwd: dir,
      config: configFor(fake.url, { subagentMaxCostUSD: 500 }),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
    });
    const result = await runner.run({ objective: "short task", cwd: dir, ownerId: "sub_bigbudget" });
    expect(result.ok).toBe(true);
    expect(result.conclusion).not.toContain("cost budget exceeded");
  }, 15_000);
});
