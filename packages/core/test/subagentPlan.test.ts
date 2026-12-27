// Built-in `plan` sub-agent type: a read-only planning agent. It gets explore's
// tool surface (no write/bash/task_board), a plan-structured role block + footer
// in its prompt, defaults to the small model, and omits the memory index. It is
// a reserved built-in, so a custom agent named "plan" does not shadow it.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildSystemPrompt as buildSystemPromptReal } from "@codepilot/system-prompt";
import { createSubagentRunner, SUBAGENT_PLAN_ROLE_BLOCK } from "@codepilot/session/subagent/subagent.js";
import { buildSubagentToolRegistry } from "@codepilot/subagent/subagentTools.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { CodepilotConfig } from "../src/types.js";
import { z } from "zod";

const tempHome = process.env.HOME ?? tmpdir();

/** A fake OpenAI-compatible model that records each request body (incl. its
 * system message and chosen model). */
function fakeModel(reply: string): Promise<{ server: Server; url: string; bodies: Record<string, unknown>[] }> {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        bodies.push(JSON.parse(body));
      } catch {
        bodies.push({ raw: body });
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null): string =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.end(`${chunk({ role: "assistant", content: reply }, null) + chunk({}, "stop")}data: [DONE]\n\n`);
    });
  });
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      done({ server, url: `http://127.0.0.1:${port}/v1`, bodies });
    }),
  );
}

describe("plan sub-agent type — role block", () => {
  it("the plan role block names the plan structure and forbids editing", () => {
    expect(SUBAGENT_PLAN_ROLE_BLOCK).toMatch(/Plan sub-agent/);
    expect(SUBAGENT_PLAN_ROLE_BLOCK).toMatch(/READ-ONLY/);
    expect(SUBAGENT_PLAN_ROLE_BLOCK).toMatch(/task footer/);
    expect(SUBAGENT_PLAN_ROLE_BLOCK).not.toContain("### Plan");
  });
});

describe("plan sub-agent type — tool surface", () => {
  it("has no write/bash/task_board tools (same as explore)", () => {
    const names = new Set(
      buildSubagentToolRegistry("plan")
        .all()
        .map((t) => t.name),
    );
    for (const n of ["write_file", "edit_file", "apply_patch", "bash", "task_board"]) {
      expect(names.has(n)).toBe(false);
    }
    for (const n of ["read_file", "grep", "glob", "web_search"]) {
      expect(names.has(n)).toBe(true);
    }
  });
});

describe("plan sub-agent type — runner integration", () => {
  let model: Server;
  let url: string;
  let bodies: Record<string, unknown>[];
  let dir: string;

  beforeAll(async () => {
    ({ server: model, url, bodies } = await fakeModel("### Plan\n- step 1"));
    dir = mkdtempSync(join(tempHome, "subplan-"));
    // A project-state memory file the sub-agent would normally index.
    writeFileSync(join(dir, "MEMORY.md"), "# Project memory\nPLAN_TEST_MEMORY_MARKER present\n");
  });
  afterAll(() => {
    model.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function makeRunner(opts?: { resolvePlanAsCustom?: boolean }) {
    const config = {
      sandbox: { mode: "off" },
      provider: "openai",
      baseURL: url,
      apiKey: "x",
      model: "fake-big",
      smallModel: "fake-small",
    } as unknown as CodepilotConfig;
    return createSubagentRunner({
      buildSystemPrompt: (req) => buildSystemPromptReal(req),
      cwd: dir,
      config,
      model: "fake-big",
      projectStateDir: () => dir,
      buildToolRegistry: (agentType) => buildSubagentToolRegistry(agentType),
      // Pretend a custom agent named "plan" exists; the built-in must win.
      resolveCustomAgent: opts?.resolvePlanAsCustom
        ? async (name) =>
            name === "plan"
              ? ({
                  name: "plan",
                  description: "",
                  body: "CUSTOM_PLAN_BODY",
                  path: "",
                  source: "project",
                } as never)
              : undefined
        : undefined,
    });
  }

  it("prompt carries the plan footer + role block and defaults to the small model", async () => {
    const before = bodies.length;
    await makeRunner().run({
      objective: "design the feature",
      cwd: dir,
      agentType: "plan",
      ownerId: "sub_plan_1",
    });
    const body = bodies[before]!;
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    const system = (body.system as string) ?? JSON.stringify(messages.find((m) => m.role === "system")?.content ?? "");
    const all = JSON.stringify(messages) + String(system);
    // Plan role advertised in the system prompt…
    expect(all).toContain("Plan sub-agent");
    // …and the first user message carries the qualitative plan footer (no
    // section template), not Findings.
    expect(all).toMatch(/emit ONE final plan/);
    expect(all).toMatch(/Do not wait for another turn/);
    expect(all).not.toMatch(/### Findings/);
    // Defaults to the small model (no explicit `model` passed).
    expect(body.model).toBe("fake-small");
  });

  it("omits the project memory index from the plan prompt", async () => {
    const before = bodies.length;
    await makeRunner().run({
      objective: "x",
      cwd: dir,
      agentType: "plan",
      ownerId: "sub_plan_2",
    });
    const body = bodies[before]!;
    const all = JSON.stringify(body);
    expect(all).not.toContain("PLAN_TEST_MEMORY_MARKER");
  });

  it("an explicit model overrides the small-model default", async () => {
    const before = bodies.length;
    await makeRunner().run({
      objective: "x",
      cwd: dir,
      agentType: "plan",
      model: "fake-big",
      ownerId: "sub_plan_3",
    });
    expect(bodies[before]!.model).toBe("fake-big");
  });

  it("is a reserved built-in: a custom agent named 'plan' does not shadow it", async () => {
    const before = bodies.length;
    await makeRunner({ resolvePlanAsCustom: true }).run({
      objective: "x",
      cwd: dir,
      agentType: "plan",
      ownerId: "sub_plan_4",
    });
    const all = JSON.stringify(bodies[before]!);
    // The built-in plan role block is used, not the custom body.
    expect(all).toContain("Plan sub-agent");
    expect(all).not.toContain("CUSTOM_PLAN_BODY");
  });
});

describe("subagent depth propagation and cost estimation", () => {
  it("preserves caller-incremented depth without double-incrementing and estimates costUSD", async () => {
    let call = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        call += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (payload: object): string => `data: ${JSON.stringify(payload)}\n\n`;
        if (call === 1) {
          res.end(
            `${chunk({
              id: "x1",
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
                        function: { name: "probe_depth", arguments: "{}" },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}data: [DONE]\n\n`,
          );
        } else {
          res.end(
            `${chunk({
              id: "x2",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "### Findings\n- ok" },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 1_000, completion_tokens: 500 },
            })}data: [DONE]\n\n`,
          );
        }
      });
    });

    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    const { port } = server.address() as { port: number };
    const dir = mkdtempSync(join(tempHome, "subdepth-"));
    const seenDepths: number[] = [];
    try {
      const config = {
        sandbox: { mode: "off" },
        provider: "openai",
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: "x",
        model: "gpt-4o",
        smallModel: "gpt-4o",
      } as unknown as CodepilotConfig;
      const runner = createSubagentRunner({
        buildSystemPrompt: (req) => buildSystemPromptReal(req),
        cwd: dir,
        config,
        model: "gpt-4o",
        projectStateDir: () => dir,
        buildToolRegistry: () => {
          const r = new ToolRegistry();
          r.register({
            name: "probe_depth",
            description: "record ctx.subagentDepth",
            inputSchema: z.object({}),
            permission: "read",
            async execute(_input, ctx) {
              seenDepths.push(ctx.subagentDepth ?? -1);
              return { content: `depth=${ctx.subagentDepth}` };
            },
          });
          return r;
        },
      });

      const res = await runner.run({
        objective: "check depth",
        cwd: dir,
        depth: 1,
        ownerId: "sub_depth_1",
      });
      expect(res.ok).toBe(true);
      expect(seenDepths).toEqual([1]);
      expect(res.usage?.input).toBe(1_000);
      expect(res.usage?.output).toBe(500);
      // gpt-4o pricing: $2.5/1M input + $10/1M output = 0.0025 + 0.005 = 0.0075
      expect(res.usage?.costUSD).toBeCloseTo(0.0075, 6);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
