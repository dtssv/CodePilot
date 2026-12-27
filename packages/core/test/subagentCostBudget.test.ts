// Sub-agent cost ceiling: cumulative spend across one run (retries included)
// aborts the run at an agent-loop checkpoint once it crosses subagentMaxCostUSD.

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createSubagentRunner } from "@codepilot/session/subagent/subagent.js";
import { createCostLedger, createTreeCostLedger, subagentCostBudget } from "@codepilot/subagent/subagentCostLedger.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { taskTool } from "@codepilot/subagent/task.js";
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

async function fakeOpenAi(decide: (call: number) => "tool" | "final"): Promise<{ server: Server; url: string; calls: () => number }> {
  let call = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      call += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (decide(call) === "tool") {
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
                        id: `tc_${call}`,
                        type: "function",
                        function: { name: "probe_noop", arguments: "{}" },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            }) + sse(usageChunk())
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
                  delta: { role: "assistant", content: "### Findings\ndone" },
                  finish_reason: "stop",
                },
              ],
            }) + sse(usageChunk())
          }data: [DONE]\n\n`,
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
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url, { subagentMaxCostUSD: 2 }),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
    });
    const result = await runner.run({
      objective: "loop forever",
      cwd: dir,
      ownerId: "sub_cost",
    });
    expect(result.ok).toBe(false);
    expect(result.conclusion).toContain("cost budget exceeded");
    expect(result.conclusion).toContain("$2");
    // The ceiling stops the run early — nowhere near the unbounded loop.
    expect(fake.calls()).toBeLessThan(8);
  }, 15_000);

  it("a shared tree ceiling aborts a later run once the pool is exhausted", async () => {
    const dir = mkdtempSync(join(tempHome, "subtreecost-"));
    dirs.push(dir);
    // tree ceiling $4: run 1 (3 roundtrips ≈ $3.15) completes under it, then
    // run 2 (unbounded loop) trips the pool after its first roundtrip or two.
    const tree = createTreeCostLedger(4);
    const fake = await fakeOpenAi((call) => (call > 2 ? "final" : "tool"));
    servers.push(fake.server);
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
      treeCostLedger: tree,
    });
    const first = await runner.run({
      objective: "short task",
      cwd: dir,
      ownerId: "sub_tree_a",
    });
    expect(first.ok).toBe(true);
    expect(tree.usd).toBeGreaterThan(2);
    expect(tree.exceeded).toBe(false);

    const fakeLoop = await fakeOpenAi(() => "tool");
    servers.push(fakeLoop.server);
    const runner2 = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fakeLoop.url),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
      treeCostLedger: tree,
    });
    const second = await runner2.run({
      objective: "loop forever",
      cwd: dir,
      ownerId: "sub_tree_b",
    });
    expect(second.ok).toBe(false);
    expect(second.conclusion).toContain("subagentTreeMaxCostUSD");
    expect(second.conclusion).toContain("cost budget exceeded");
    expect(tree.exceeded).toBe(true);
    // the pool stopped the loop almost immediately — nowhere near uncapped
    expect(fakeLoop.calls()).toBeLessThan(6);
  }, 20_000);

  it("an already-exhausted pool refuses a fresh spawn before any provider roundtrip", async () => {
    const dir = mkdtempSync(join(tempHome, "subtreepre-"));
    dirs.push(dir);
    const tree = createTreeCostLedger(1);
    tree.track(2);
    expect(tree.exceeded).toBe(true);
    const fake = await fakeOpenAi(() => "tool");
    servers.push(fake.server);
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
      treeCostLedger: tree,
    });
    const result = await runner.run({
      objective: "anything",
      cwd: dir,
      ownerId: "sub_tree_pre",
    });
    expect(result.ok).toBe(false);
    expect(result.conclusion).toContain("Refused");
    expect(result.conclusion).toContain("subagentTreeMaxCostUSD");
    expect(fake.calls()).toBe(0);
  }, 15_000);

  it("a nested spawn inside a run draws from the same tree pool", async () => {
    const dir = mkdtempSync(join(tempHome, "subnested-"));
    dirs.push(dir);
    // Scripted sequence over one shared fake server: the parent's first turn
    // dispatches task, the child runs two probe rounds and finishes, then the
    // parent finishes. Every roundtrip reports the same usage chunk (~$1.05 at
    // sonnet prices), so pool total must equal all five roundtrips — parent-only
    // accounting would stop at two.
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        serverCalls += 1;
        const call = serverCalls;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (call === 1) {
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
                          id: "tc_task",
                          type: "function",
                          function: {
                            name: "task",
                            arguments: JSON.stringify({
                              objective: "child work",
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              }) + sse(usageChunk())
            }data: [DONE]\n\n`,
          );
        } else if (call <= 3) {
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
                          id: `tc_${call}`,
                          type: "function",
                          function: { name: "probe_noop", arguments: "{}" },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              }) + sse(usageChunk())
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
                    delta: { role: "assistant", content: "### Findings\ndone" },
                    finish_reason: "stop",
                  },
                ],
              }) + sse(usageChunk())
            }data: [DONE]\n\n`,
          );
        }
      });
    });
    servers.push(server);
    let serverCalls = 0;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const url = `http://127.0.0.1:${port}/v1`;

    const tree = createTreeCostLedger(20);
    const registry = () => {
      const r = probeRegistry();
      r.register(taskTool as never);
      return r;
    };
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(url),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: registry,
      treeCostLedger: tree,
    });
    const prevRunner = (taskTool as { runner?: unknown }).runner;
    (taskTool as { runner?: unknown }).runner = runner;
    try {
      const result = await runner.run({
        objective: "parent work",
        cwd: dir,
        ownerId: "sub_nested_parent",
      });
      expect(result.ok).toBe(true);
      // five roundtrips at $1.05: parent 2 (task dispatch + final), child 3.
      // Without propagation the pool would hold only the parent's $2.10.
      expect(tree.usd).toBeCloseTo(5.25, 2);
    } finally {
      (taskTool as { runner?: unknown }).runner = prevRunner;
    }
  }, 30_000);

  it("subagentCostBudget treats zero, negative, and non-number values as disabled", () => {
    expect(subagentCostBudget(undefined)).toBeUndefined();
    expect(subagentCostBudget(0)).toBeUndefined();
    expect(subagentCostBudget(-5)).toBeUndefined();
    expect(subagentCostBudget("5")).toBeUndefined();
    expect(subagentCostBudget(5)).toBe(5);
  });

  it("tree pool exhausts at the exact boundary, matching the per-run ceiling semantics", () => {
    const tree = createTreeCostLedger(5);
    tree.track(2.5);
    expect(tree.exceeded).toBe(false);
    tree.track(2.5);
    expect(tree.usd).toBe(5);
    expect(tree.exceeded).toBe(true);
  });

  it("treeCostLedger latches one-way and accumulates across trackers", () => {
    const tree = createTreeCostLedger(5);
    expect(tree.exceeded).toBe(false);
    tree.track(2);
    expect(tree.exceeded).toBe(false);
    tree.track(3.5);
    expect(tree.usd).toBeCloseTo(5.5);
    expect(tree.exceeded).toBe(true);
  });

  it("cost ledger feeds the tree only priced spend and trips on tree exhaustion", () => {
    const tree = createTreeCostLedger(0.5);
    let fired = 0;
    const ledger = createCostLedger({
      budgetUsd: undefined,
      tree,
      model: "claude-sonnet-4.5",
      onExceeded: () => fired++,
      onDegraded: () => undefined,
    });
    ledger.track({ input: 100_000, output: 50_000 });
    expect(tree.usd).toBeGreaterThan(0);
    expect(tree.exceeded).toBe(true);
    expect(ledger.exceeded).toBe(true);
    expect(fired).toBe(1);
  });

  it("unpriced usage with a tree but no per-run ceiling degrades exactly once", () => {
    const tree = createTreeCostLedger(1.0);
    let degraded = 0;
    const ledger = createCostLedger({
      budgetUsd: undefined,
      tree,
      model: "totally-unpriced-model-9000",
      onExceeded: () => undefined,
      onDegraded: () => degraded++,
    });
    ledger.track({ input: 100, output: 50 });
    ledger.track({ input: 100, output: 50 });
    expect(degraded).toBe(1);
    expect(tree.usd).toBe(0);
    expect(ledger.exceeded).toBe(false);
  });

  it("tree-only exhaustion annotates and flips the outcome even without a per-run ceiling", async () => {
    const dir = mkdtempSync(join(tempHome, "subtreeonly-"));
    dirs.push(dir);
    const tree = createTreeCostLedger(1);
    const fake = await fakeOpenAi(() => "tool");
    servers.push(fake.server);
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
      treeCostLedger: tree,
    });
    const result = await runner.run({
      objective: "loop forever",
      cwd: dir,
      ownerId: "sub_tree_only",
    });
    expect(result.ok).toBe(false);
    expect(result.conclusion).toContain("subagentTreeMaxCostUSD");
    expect(result.conclusion).not.toContain("subagentMaxCostUSD ceiling");
  }, 15_000);

  it("an uncapped run never sees the budget annotation", async () => {
    const dir = mkdtempSync(join(tempHome, "subcost-ok-"));
    dirs.push(dir);
    const fake = await fakeOpenAi((call) => (call > 2 ? "final" : "tool"));
    servers.push(fake.server);
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
    });
    const result = await runner.run({
      objective: "short task",
      cwd: dir,
      ownerId: "sub_uncapped",
    });
    expect(result.ok).toBe(true);
    expect(result.conclusion).not.toContain("cost budget exceeded");
  }, 15_000);

  it("a generous ceiling does not interrupt a normal run", async () => {
    const dir = mkdtempSync(join(tempHome, "subcost-big-"));
    dirs.push(dir);
    const fake = await fakeOpenAi((call) => (call > 2 ? "final" : "tool"));
    servers.push(fake.server);
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url, { subagentMaxCostUSD: 500 }),
      model: "claude-sonnet-4.5",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
    });
    const result = await runner.run({
      objective: "short task",
      cwd: dir,
      ownerId: "sub_bigbudget",
    });
    expect(result.ok).toBe(true);
    expect(result.conclusion).not.toContain("cost budget exceeded");
  }, 15_000);

  it("unpriced model with a configured ceiling surfaces degraded enforcement instead of silently no-oping", async () => {
    const dir = mkdtempSync(join(tempHome, "subcost-degraded-"));
    dirs.push(dir);
    const fake = await fakeOpenAi((call) => (call > 2 ? "final" : "tool"));
    servers.push(fake.server);
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url, {
        subagentMaxCostUSD: 2,
        model: "totally-unpriced-model-9000",
        smallModel: "totally-unpriced-model-9000",
      }),
      model: "totally-unpriced-model-9000",
      projectStateDir: () => dir,
      buildToolRegistry: () => probeRegistry(),
    });
    const live: import("../src/types.js").Event[] = [];
    const result = await runner.run({
      objective: "short task",
      cwd: dir,
      ownerId: "sub_degraded",
      onLiveEvent: (e) => live.push(e),
    });
    // Degraded ≠ blocked: the run still completes.
    expect(result.ok).toBe(true);
    // The degraded enforcement is visible — an operator never believes a
    // ceiling holds when it cannot.
    const degraded = live.find((e) => e.type === "error" && e.message.includes("NOT enforced"));
    expect(degraded).toBeTruthy();
    // Exactly once — not per usage event.
    expect(live.filter((e) => e.type === "error" && e.message.includes("NOT enforced")).length).toBe(1);
  }, 15_000);
});
