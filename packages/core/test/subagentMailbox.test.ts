// Background sub-agent mailbox: a user message pushed mid-run enters the
// child's transcript at a turn boundary and reaches the provider as input.

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createSubagentRunner } from "../src/subagent/subagent.js";
import { BackgroundSubagentRegistry, type SubagentMailbox } from "../src/tools/subagentJobs.js";
import { executeSubagentSteer } from "../src/tools/subagentControl.js";
import { ToolRegistry } from "../src/tools/types.js";
import type { CodepilotConfig } from "../src/types.js";

const tempHome = process.env.HOME ?? tmpdir();

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function fakeOpenAi(
  decide: (call: number, body: string) => "tool" | "final",
): Promise<{ server: Server; url: string; bodies: string[] }> {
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
          }) + "data: [DONE]\n\n",
        );
      } else {
        res.end(
          sse({
            id: "final",
            object: "chat.completion.chunk",
            choices: [{
              index: 0,
              delta: { role: "assistant", content: "### Findings\nmailbox observed" },
              finish_reason: "stop",
            }],
          }) + "data: [DONE]\n\n",
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}/v1`, bodies };
}

function configFor(url: string): CodepilotConfig {
  return {
    provider: "openai",
    baseURL: url,
    apiKey: "x",
    model: "fake",
    smallModel: "fake",
    turnRetries: 0,
  } as unknown as CodepilotConfig;
}

describe("background sub-agent mailbox", () => {
  const dirs: string[] = [];
  const servers: Server[] = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("a steered message reaches the provider and the durable transcript mid-run", async () => {
    const dir = mkdtempSync(join(tempHome, "submail-"));
    dirs.push(dir);
    // Loop tool calls until the steer text shows up in the request body, then finish.
    const fake = await fakeOpenAi((call, body) =>
      body.includes("use the blue pipeline") || call > 500 ? "final" : "tool",
    );
    servers.push(fake.server);
    const registry = new ToolRegistry();
    registry.register({
      name: "probe_noop",
      description: "noop step probe",
      inputSchema: z.object({}),
      permission: "read",
      execute: async () => ({ content: "step done" }),
    });
    const runner = createSubagentRunner({
      cwd: dir,
      config: configFor(fake.url),
      model: "fake",
      projectStateDir: () => dir,
      buildToolRegistry: () => registry,
    });
    const mailbox: SubagentMailbox = { items: [] };
    const runPromise = runner.run({
      objective: "compare pipelines",
      cwd: dir,
      ownerId: "sub_mail",
      mailbox,
    });
    // Steer once the run is verifiably mid-loop (first request already sent).
    for (let i = 0; i < 100 && fake.bodies.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(fake.bodies.length).toBeGreaterThan(0);
    mailbox.items.push({ source: "user", text: "use the blue pipeline" });
    const result = await runPromise;
    expect(result.ok).toBe(true);
    expect(fake.bodies.some((b) => b.includes("use the blue pipeline"))).toBe(true);
    const transcript = readFileSync(join(dir, "subagents", "sub_mail.jsonl"), "utf8");
    const steerLine = transcript.split("\n").find((l) => l.includes("use the blue pipeline"));
    expect(steerLine).toBeTruthy();
    expect(steerLine).toContain('"role":"user"');
    expect(steerLine).toContain('"steer":true');
  }, 15_000);

  it("registry steer: running jobs accept, unknown and finished jobs reject", async () => {
    const reg = new BackgroundSubagentRegistry();
    const mailbox: SubagentMailbox = { items: [] };
    let settle!: (v: { conclusion: string; steps: number; ok: boolean }) => void;
    const done = new Promise<{ conclusion: string; steps: number; ok: boolean }>((r) => { settle = r; });
    reg.register({
      sessionId: "sub_x",
      objective: "obj",
      runSeq: 1,
      controller: new AbortController(),
      done,
      mailbox,
    });
    expect(reg.steer("sub_missing", "hi")).toBe(false);
    expect(reg.steer("sub_x", "first")).toBe(true);
    expect(mailbox.items).toEqual([{ source: "user", text: "first" }]);
    settle({ conclusion: "done", steps: 1, ok: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(reg.steer("sub_x", "too late")).toBe(false);
    expect(mailbox.items).toHaveLength(1);
  });

  it("executeSubagentSteer reports non-delivery for a finished job", async () => {
    const reg = new BackgroundSubagentRegistry();
    const done = Promise.resolve({ conclusion: "c", steps: 1, ok: true });
    reg.register({
      sessionId: "sub_fin",
      objective: "obj",
      runSeq: 1,
      controller: new AbortController(),
      done,
      mailbox: { items: [] },
    });
    await new Promise((r) => setTimeout(r, 20));
    const res = executeSubagentSteer(reg, "sub_fin", "hello");
    expect(res.isError).toBe(true);
    expect(res.content).toContain("was not delivered");
    expect(executeSubagentSteer(reg, "sub_nope", "hello").isError).toBe(true);
  });
});
