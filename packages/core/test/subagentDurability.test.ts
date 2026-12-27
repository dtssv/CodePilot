// Durable sub-agent transcripts are write-ahead execution evidence, not only
// post-completion continuation snapshots. These tests use a real runner against
// an OpenAI-compatible fake server and inspect the JSONL while the tool runs.

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createSubagentRunner } from "@codepilot/session/subagent/subagent.js";
import { SubagentStore } from "@codepilot/subagent/subagentStore.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { CodepilotConfig } from "../src/types.js";

const tempHome = process.env.HOME ?? tmpdir();

type SseDecision = "tool" | "final";

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function fakeOpenAi(decide: (call: number, body: string) => SseDecision): Promise<{ server: Server; url: string; bodies: string[] }> {
  const bodies: string[] = [];
  let call = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      bodies.push(body);
      call += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (decide(call, body) === "tool") {
        res.end(
          `${sse({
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
                      id: "tc_probe",
                      type: "function",
                      function: { name: "probe_durable", arguments: "{}" },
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
          `${sse({
            id: "final",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "### Findings\n- done" },
                finish_reason: "stop",
              },
            ],
          })}data: [DONE]\n\n`,
        );
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const { port } = server.address() as { port: number };
  return { server, url: `http://127.0.0.1:${port}/v1`, bodies };
}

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

describe("sub-agent durable write-ahead transcript", () => {
  const dirs: string[] = [];
  const servers: Server[] = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("persists the initial input and tool_started before the tool body executes", async () => {
    const dir = mkdtempSync(join(tempHome, "subdur-"));
    dirs.push(dir);
    const fake = await fakeOpenAi((call) => (call === 1 ? "tool" : "final"));
    servers.push(fake.server);
    const seen = { initial: false, started: false, fileMissing: false };
    const registry = new ToolRegistry();
    registry.register({
      name: "probe_durable",
      description: "observe durable log state",
      inputSchema: z.object({}),
      permission: "read",
      execute: async () => {
        try {
          const raw = readFileSync(join(dir, "subagents", "sub_durable.jsonl"), "utf8");
          seen.initial = raw.includes("durable write ahead");
          seen.started = raw.includes('"type":"tool_started"') && raw.includes("tc_probe");
        } catch {
          seen.fileMissing = true;
        }
        return { content: "observed" };
      },
    });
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
    const result = await runner.run({
      objective: "durable write ahead",
      cwd: dir,
      ownerId: "sub_durable",
    });
    expect(result.ok).toBe(true);
    expect(seen).toEqual({ initial: true, started: true, fileMissing: false });
  }, 15_000);

  it("does not contact the provider when initial input admission cannot persist", async () => {
    const dir = mkdtempSync(join(tempHome, "subdur-block-"));
    dirs.push(dir);
    // A plain file where the subagents directory must be created makes every
    // transcript append fail before the first provider request.
    writeFileSync(join(dir, "subagents"), "not a directory", "utf8");
    const fake = await fakeOpenAi(() => "final");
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
      buildToolRegistry: () => new ToolRegistry(),
    });
    await expect(
      runner.run({
        objective: "must not start",
        cwd: dir,
        ownerId: "sub_blocked",
      }),
    ).rejects.toThrow();
    expect(fake.bodies).toHaveLength(0);
  }, 15_000);

  it("seals a crashed started mutating call before persisting the resume follow-up", async () => {
    const dir = mkdtempSync(join(tempHome, "subdur-resume-"));
    dirs.push(dir);
    mkdirSync(join(dir, "subagents"), { recursive: true });
    const prior = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "original objective" }],
      },
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tc_write",
            name: "write_file",
            input: { path: "x" },
          },
        ],
      },
      { type: "tool_started", toolCallId: "tc_write", name: "write_file" },
    ];
    writeFileSync(join(dir, "subagents", "sub_crash_resume.jsonl"), `${prior.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const fake = await fakeOpenAi(() => "final");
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
      buildToolRegistry: () => new ToolRegistry(),
    });
    await runner.run({
      objective: "continue after crash",
      cwd: dir,
      ownerId: "sub_crash_resume",
      resumeSessionId: "sub_crash_resume",
    });
    const lines = readFileSync(join(dir, "subagents", "sub_crash_resume.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as {
            type?: string;
            error?: { code?: string };
            content?: unknown[];
          },
      );
    const sealIndex = lines.findIndex((e) => e.type === "tool_result" && e.error?.code === "outcome_unknown");
    const followupIndex = lines.findIndex((e) => e.type === "message" && JSON.stringify(e.content).includes("continue after crash"));
    expect(sealIndex).toBeGreaterThanOrEqual(0);
    expect(followupIndex).toBeGreaterThan(sealIndex);
  }, 15_000);

  it("keeps control evidence loadable without dropping the model transcript", async () => {
    const dir = mkdtempSync(join(tempHome, "subdur-store-"));
    dirs.push(dir);
    const store = new SubagentStore(dir);
    await store.append("sub_control", {
      type: "tool_started",
      toolCallId: "c1",
      name: "write_file",
    } as never);
    await store.append("sub_control", {
      type: "tool_invocation",
      invocationId: "c1",
      name: "write_file",
      phase: "started",
    } as never);
    expect((await store.load("sub_control")).map((e) => e.type)).toEqual(["tool_started", "tool_invocation"]);
  });
});
