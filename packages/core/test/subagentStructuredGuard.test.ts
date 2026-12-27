// Structured-output guard: report_result is the contract-enforced channel —
// schema violations are in-loop corrective tool errors, the first valid
// capture wins, and prose extraction survives only as a validated fallback.

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createSubagentRunner } from "@codepilot/session/subagent/subagent.js";
import { createReportResultCapture, createReportResultTool } from "@codepilot/subagent/reportResultTool.js";
import { validateAgainstJsonSchema } from "@codepilot/subagent/outcome.js";
import { ToolRegistry, type ToolDef } from "@codepilot/kernel/types.js";
import type { CodepilotConfig } from "../src/types.js";

// ---------------------------------------------------------------------------
// Unit: the schema validator
// ---------------------------------------------------------------------------

describe("validateAgainstJsonSchema", () => {
  const schema = {
    type: "object",
    properties: {
      name: { type: "string", minLength: 1 },
      count: { type: "integer", minimum: 0 },
      tags: { type: "array", items: { type: "string" }, maxItems: 3 },
      mode: { enum: ["fast", "slow"] },
    },
    required: ["name", "count"],
    additionalProperties: false,
  };

  it("accepts a conforming payload", () => {
    const r = validateAgainstJsonSchema({ name: "x", count: 2, tags: ["a"], mode: "fast" }, schema);
    expect(r.ok).toBe(true);
  });

  it("reports path-precise violations", () => {
    const r = validateAgainstJsonSchema({ count: -1, tags: ["a", "b", "c", "d"], extra: 1, mode: "wild" }, schema);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const joined = r.errors.join("\n");
    expect(joined).toContain("root.name: required property missing");
    expect(joined).toContain("root.count: below minimum 0");
    expect(joined).toContain("root.tags: more than maxItems 3");
    expect(joined).toContain("root.extra: additional property not allowed");
    expect(joined).toContain("root.mode: not one of the enum values");
  });

  it("distinguishes integer from number and validates nested objects", () => {
    const r = validateAgainstJsonSchema(
      { outer: { inner: 1.5 } },
      {
        type: "object",
        properties: {
          outer: {
            type: "object",
            properties: { inner: { type: "integer" } },
            required: ["inner"],
          },
        },
        required: ["outer"],
      },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join()).toContain("root.outer.inner: expected type integer");
  });

  it("supports anyOf combinators", () => {
    const either = { anyOf: [{ type: "string" }, { type: "number" }] };
    expect(validateAgainstJsonSchema("s", either).ok).toBe(true);
    expect(validateAgainstJsonSchema(7, either).ok).toBe(true);
    expect(validateAgainstJsonSchema(true, either).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Unit: the report_result tool itself
// ---------------------------------------------------------------------------

describe("createReportResultTool", () => {
  const schema = {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
  };

  function ctx() {
    return {
      cwd: tmpdir(),
      sessionId: "t",
      config: {} as never,
      permissions: {} as never,
      artifacts: {} as never,
      signal: new AbortController().signal,
    } as never;
  }

  it("captures a conforming payload exactly once", async () => {
    const capture = createReportResultCapture();
    const tool = createReportResultTool(schema, capture);
    const first = await tool.execute({ result: { answer: "42" } }, ctx());
    expect(first.isError).toBeFalsy();
    expect(capture.captured).toBe(true);
    expect(capture.payload).toEqual({ answer: "42" });

    const second = await tool.execute({ result: { answer: "changed" } }, ctx());
    expect(second.isError).toBe(true);
    expect(second.content).toContain("already submitted");
    expect(capture.payload).toEqual({ answer: "42" });
  });

  it("rejects violations as corrective tool errors without capturing", async () => {
    const capture = createReportResultCapture();
    const tool = createReportResultTool(schema, capture);
    const bad = await tool.execute({ result: { wrong: 1 } }, ctx());
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("root.answer: required property missing");
    expect(capture.captured).toBe(false);
    // The correction path: a later conforming call is still accepted.
    const good = await tool.execute({ result: { answer: "fixed" } }, ctx());
    expect(good.isError).toBeFalsy();
    expect(capture.captured).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// End-to-end: fake OpenAI server emitting report_result tool calls
// ---------------------------------------------------------------------------

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

let toolCallSeq = 0;
function toolCallChunk(name: string, args: string): string {
  toolCallSeq += 1;
  return `${sse({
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
              id: `tc_${toolCallSeq}`,
              type: "function",
              function: { name, arguments: args },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  })}data: [DONE]\n\n`;
}

function finalChunk(text: string): string {
  return `${sse({
    id: "final",
    object: "chat.completion.chunk",
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content: text },
        finish_reason: "stop",
      },
    ],
  })}data: [DONE]\n\n`;
}

type Step = { kind: "report"; args: unknown } | { kind: "probe" } | { kind: "final"; text: string };

async function fakeOpenAiScripted(steps: Step[]): Promise<{ server: Server; url: string }> {
  let call = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const step = steps[Math.min(call, steps.length - 1)]!;
      call += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (step.kind === "report") {
        res.end(toolCallChunk("report_result", JSON.stringify({ result: step.args })));
      } else if (step.kind === "probe") {
        res.end(toolCallChunk("probe_tool", "{}"));
      } else {
        res.end(finalChunk(step.text));
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const { port } = server.address() as { port: number };
  return { server, url: `http://127.0.0.1:${port}/v1` };
}

const probeTool: ToolDef = {
  name: "probe_tool",
  description: "probe",
  inputSchema: z.object({}),
  permission: "read",
  execute: async () => ({ content: "probed" }),
};

function configFor(url: string): CodepilotConfig {
  return {
    sandbox: { mode: "off" },
    provider: "openai",
    baseURL: url,
    apiKey: "x",
    model: "fake",
    smallModel: "fake",
    turnRetries: 0,
  } as unknown as CodepilotConfig;
}

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    score: { type: "integer" },
  },
  required: ["summary", "score"],
  additionalProperties: false,
};

describe("subagent structured-output guard (end-to-end)", () => {
  const servers: Server[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    while (servers.length) servers.pop()!.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function harness() {
    const dir = mkdtempSync(join(tmpdir(), "sg-"));
    dirs.push(dir);
    const registry = new ToolRegistry();
    registry.register(probeTool);
    return { dir, registry };
  }

  it("captures the result through report_result and returns clean fenced JSON", async () => {
    const { dir, registry } = harness();
    const fake = await fakeOpenAiScripted([
      { kind: "report", args: { summary: "all good", score: 9 } },
      { kind: "final", text: "done" },
    ]);
    servers.push(fake.server);
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url),
      model: "fake",
      projectStateDir: () => dir,
      buildToolRegistry: () => registry,
    });
    const out = await runner.run({
      objective: "check things",
      cwd: dir,
      agentType: "explore",
      outputSchema: OUTPUT_SCHEMA,
    });
    expect(out.ok).toBe(true);
    const m = out.conclusion.match(/```json\n([\s\S]*?)\n```/);
    expect(m).toBeTruthy();
    expect(JSON.parse(m![1]!)).toEqual({ summary: "all good", score: 9 });
  }, 20_000);

  it("a violating payload is corrected in-loop: error feedback then conforming retry", async () => {
    const { dir, registry } = harness();
    const fake = await fakeOpenAiScripted([
      { kind: "report", args: { summary: "missing score" } },
      { kind: "report", args: { summary: "fixed", score: 3 } },
      { kind: "final", text: "done" },
    ]);
    servers.push(fake.server);
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url),
      model: "fake",
      projectStateDir: () => dir,
      buildToolRegistry: () => registry,
    });
    const out = await runner.run({
      objective: "check things",
      cwd: dir,
      agentType: "explore",
      outputSchema: OUTPUT_SCHEMA,
    });
    expect(out.ok).toBe(true);
    const m = out.conclusion.match(/```json\n([\s\S]*?)\n```/);
    expect(JSON.parse(m![1]!)).toEqual({ summary: "fixed", score: 3 });
  }, 20_000);

  it("prose JSON survives only as a validated fallback when the tool is never called", async () => {
    const { dir, registry } = harness();
    const fake = await fakeOpenAiScripted([{ kind: "probe" }, { kind: "final", text: '{"summary": "in prose", "score": 5}' }]);
    servers.push(fake.server);
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url),
      model: "fake",
      projectStateDir: () => dir,
      buildToolRegistry: () => registry,
    });
    const out = await runner.run({
      objective: "check things",
      cwd: dir,
      agentType: "explore",
      outputSchema: OUTPUT_SCHEMA,
    });
    expect(out.ok).toBe(true);
    expect(out.conclusion).toContain('"summary": "in prose"');
  }, 20_000);

  it("schema-violating prose is rejected and the fallback is validated, not trusted", async () => {
    const { dir, registry } = harness();
    const fake = await fakeOpenAiScripted([{ kind: "probe" }, { kind: "final", text: '{"summary": "no score at all"}' }]);
    servers.push(fake.server);
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: configFor(fake.url),
      model: "fake",
      projectStateDir: () => dir,
      buildToolRegistry: () => registry,
    });
    const out = await runner.run({
      objective: "check things",
      cwd: dir,
      agentType: "explore",
      outputSchema: OUTPUT_SCHEMA,
    });
    expect(out.ok).toBe(false);
    expect(out.conclusion).toContain("violates the output schema");
    expect(out.conclusion).toContain("root.score: required property missing");
  }, 20_000);
});
