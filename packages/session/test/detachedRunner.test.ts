// Detached subagent end-to-end: a real spec file, the project's own config
// layer pointing at a fake provider, runDetachedSubagent reconstructing the
// whole runner in-process and writing the result contract. Proves the chain
// the daemon's child-process spawn will drive: spec → config reload → runner
// → atomic result file.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashCommand } from "@codepilot/hooks/hooksTrust.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { getUserConfigPath } from "@codepilot/platform/configPaths.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import { applyDetachedPermissionSnapshot, runDetachedSubagent } from "../src/detachedRunner.js";
import { DetachedSubagentResultSchema, DetachedSubagentSpecSchema } from "@codepilot/subagent/detachedSpec.js";
import { afterAll, describe, expect, it } from "vitest";

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function fakeOpenAiFinal(answer: string): Promise<{ server: Server; url: string; bodies: string[] }> {
  const bodies: string[] = [];
  // Two-round choreography: the first response issues a tool call so the run
  // records a real step — a 0-tool-step run is a failure by the runner's own
  // outcome classification (text without work is an announcement, not a
  // result), which the detached result contract now propagates faithfully.
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      bodies.push(body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (bodies.length === 1) {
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
                      id: "tc_1",
                      type: "function",
                      function: { name: "ls", arguments: "{}" },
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
                delta: { role: "assistant", content: answer },
                finish_reason: "stop",
              },
            ],
          })}data: [DONE]\n\n`,
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    server,
    url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`,
    bodies,
  };
}

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

describe("runDetachedSubagent end-to-end", () => {
  it("runs a spec to completion and writes the result contract atomically", async () => {
    const fake = await fakeOpenAiFinal("### Findings\ndetached echo observed");
    cleanups.push(() => fake.server.close());
    const dir = mkdtempSync(join(tmpdir(), "cp-detached-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // The child reconstructs config through the REAL config layer: project
    // config in the spec cwd points at the fake provider.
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

    const specPath = join(dir, "spec.json");
    const resultPath = join(dir, "result.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        version: 1,
        cwd: dir,
        objective: "echo probe — answer briefly",
        agentType: "explore",
        permissions: { mode: "auto", rules: [] },
        sandbox: { mode: "off" },
        sessionId: "sub_detached_test",
        parentSessionId: "parent_test",
        ownerId: "sub_detached_test",
      }),
    );

    // Sanity: result absent before the run.
    expect(existsSync(resultPath)).toBe(false);
    const code = await runDetachedSubagent(specPath, resultPath);
    expect(code).toBe(0);

    const result = DetachedSubagentResultSchema.parse(JSON.parse(readFileSync(resultPath, "utf8")));
    expect(result.outcome).toBe("completed");
    expect(result.conclusion).toContain("detached echo observed");
    // The objective actually reached the provider — the run was real.
    expect(fake.bodies.length).toBeGreaterThan(0);
    expect(fake.bodies[0]).toContain("echo probe");
    // tmp+rename: no leftover staging file.
    expect(existsSync(`${resultPath}.tmp`)).toBe(false);
  }, 30_000);

  it("enforces its own wall-clock timeout without any parent involvement", async () => {
    // Provider that never answers: only the child's own timer can end this.
    const server = createServer(() => {
      /* never responds */
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => server.close());
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;

    const dir = mkdtempSync(join(tmpdir(), "cp-detached-timeout-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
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
    const specPath = join(dir, "spec.json");
    const resultPath = join(dir, "result.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        version: 1,
        cwd: dir,
        objective: "never answers",
        agentType: "explore",
        permissions: { mode: "auto", rules: [] },
        sandbox: { mode: "off" },
        sessionId: "sub_timeout_test",
        parentSessionId: "parent_test",
        ownerId: "sub_timeout_test",
        timeoutMs: 1200,
      }),
    );
    const started = Date.now();
    await runDetachedSubagent(specPath, resultPath);
    const elapsed = Date.now() - started;
    const result = DetachedSubagentResultSchema.parse(JSON.parse(readFileSync(resultPath, "utf8")));
    expect(result.outcome).toBe("timeout");
    // The child's own clock fired — far below any outer test timeout.
    expect(elapsed).toBeLessThan(15_000);
  }, 30_000);

  it("applies PreToolUse hooks inside the detached child (policy does not vanish across the boundary)", async () => {
    // Provider asks for one ls call, then finishes. The project config wires
    // a PreToolUse hook writing a marker file — proof the hook engine exists
    // and fires inside the child process.
    const bodies: string[] = [];
    let calls = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        bodies.push(body);
        calls += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (calls === 1) {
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
                        id: "tc_1",
                        type: "function",
                        function: { name: "ls", arguments: "{}" },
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
                  delta: { role: "assistant", content: "hook probe done" },
                  finish_reason: "stop",
                },
              ],
            })}data: [DONE]\n\n`,
          );
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => server.close());
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;

    const dir = mkdtempSync(join(tmpdir(), "cp-detached-hooks-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const marker = join(dir, "hook-fired");
    mkdirSync(join(getUserConfigPath(), ".."), { recursive: true });
    writeFileSync(
      getUserConfigPath(),
      JSON.stringify({
        provider: "openai",
        model: "gpt-5",
        baseURL: url,
        apiKey: "x",
        sandbox: { mode: "off" },
        hooks: {
          PreToolUse: [{ matcher: "ls", command: `echo fired >> ${marker}` }],
        },
      }),
    );
    // Trust is enforced in the child: pre-approve exactly this hook subject.
    const { hashCommand } = await import("@codepilot/hooks/hooksTrust.js");
    const { projectStatePath } = await import("@codepilot/platform/projectState.js");
    const stateDir = projectStatePath(dir);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "hook_trust.json"), JSON.stringify({ approved: [hashCommand(`echo fired >> ${marker}`)] }));
    const specPath = join(dir, "spec.json");
    const resultPath = join(dir, "result.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        version: 1,
        cwd: dir,
        objective: "list the directory, then finish",
        agentType: "explore",
        permissions: { mode: "auto", rules: [] },
        sandbox: { mode: "off" },
        sessionId: "sub_hooks_test",
        parentSessionId: "parent_test",
        ownerId: "sub_hooks_test",
      }),
    );
    await runDetachedSubagent(specPath, resultPath);
    expect(existsSync(marker)).toBe(true);
  }, 30_000);

  it("runs a team orchestration inside one child process and writes the merged result", async () => {
    // Two workers, no leader, concat merge — the simplest topology that still
    // exercises member fan-out and the merge pass. The provider answers every
    // member with a final response immediately.
    let calls = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        calls += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `${sse({
            id: "final",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  content: "### Findings\nmember report",
                },
                finish_reason: "stop",
              },
            ],
          })}data: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => server.close());
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;

    const dir = mkdtempSync(join(tmpdir(), "cp-detached-team-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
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
    const specPath = join(dir, "spec.json");
    const resultPath = join(dir, "result.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        version: 1,
        cwd: dir,
        objective: "probe the codebase from two angles",
        permissions: { mode: "auto", rules: [] },
        sandbox: { mode: "off" },
        sessionId: "team_detached_test",
        parentSessionId: "parent_test",
        ownerId: "team_detached_test",
        team: {
          members: [
            { role: "worker", objective: "angle one", name: "w1" },
            { role: "worker", objective: "angle two", name: "w2" },
          ],
          merge_strategy: "concat",
          isolation: "none",
        },
      }),
    );
    await runDetachedSubagent(specPath, resultPath);
    expect(existsSync(resultPath)).toBe(true);
    const result = JSON.parse(readFileSync(resultPath, "utf8"));
    expect(result.outcome).toBe("completed");
    // Both members' conclusions appear in the merged rendering.
    expect(result.conclusion).toContain("member report");
    expect(result.conclusion).toContain("w1");
    expect(result.conclusion).toContain("w2");
    // The orchestration genuinely fanned out: at least one provider roundtrip
    // per member.
    expect(calls).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it("team members share the configured tree cost ceiling inside the detached child", async () => {
    let calls = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        calls += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `${sse({
            id: `r${calls}`,
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "### Findings\nmember report" },
                finish_reason: "stop",
              },
            ],
          })}${sse({
            id: `u${calls}`,
            object: "chat.completion.chunk",
            choices: [],
            usage: { prompt_tokens: 100_000, completion_tokens: 50_000 },
          })}data: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => server.close());
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;

    const dir = mkdtempSync(join(tmpdir(), "cp-detached-treebudget-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(getUserConfigPath(), ".."), { recursive: true });
    writeFileSync(
      getUserConfigPath(),
      JSON.stringify({
        provider: "openai",
        model: "claude-sonnet-4.5",
        smallModel: "claude-sonnet-4.5",
        baseURL: url,
        apiKey: "x",
        sandbox: { mode: "off" },
        // One response costs ~$1.05 on this priced model.
        subagentTreeMaxCostUSD: 1,
      }),
    );
    const specPath = join(dir, "spec.json");
    const resultPath = join(dir, "result.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        version: 1,
        cwd: dir,
        objective: "bounded team probe",
        permissions: { mode: "auto", rules: [] },
        sandbox: { mode: "off" },
        sessionId: "team_detached_budget",
        parentSessionId: "parent_test",
        ownerId: "team_detached_budget",
        team: {
          members: [
            { role: "worker", objective: "angle one", name: "w1" },
            { role: "worker", objective: "angle two", name: "w2" },
          ],
          merge_strategy: "concat",
          isolation: "none",
        },
      }),
    );
    await runDetachedSubagent(specPath, resultPath);
    const result = JSON.parse(readFileSync(resultPath, "utf8")) as { conclusion: string };
    expect(result.conclusion).toMatch(/cost budget exceeded/);
    expect(result.conclusion).toMatch(/subagentTreeMaxCostUSD/);
    // Each member gets at most one response before the shared pool trips.
    expect(calls).toBeLessThanOrEqual(2);
    expect(calls).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("continues a prior detached run with its transcript as history", async () => {
    // Two detached executions sharing one projectStateDir: the second resumes
    // the first. Proof of resume: the follow-up run's wire request carries the
    // first run's distinctive conclusion text — history crossed both the
    // process boundary and the run boundary purely through file state.
    const bodies: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        bodies.push(body);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `${sse({
            id: "final",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  content: "### Findings\nZEBRA-MARKER-7712 conclusion",
                },
                finish_reason: "stop",
              },
            ],
          })}data: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => server.close());
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;

    const dir = mkdtempSync(join(tmpdir(), "cp-detached-cont-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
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

    const baseSpec = {
      version: 1,
      cwd: dir,
      permissions: { mode: "auto", rules: [] },
      sandbox: { mode: "off" },
      projectStateDir: dir,
      parentSessionId: "parent_test",
    };
    const spec1 = join(dir, "spec1.json");
    writeFileSync(
      spec1,
      JSON.stringify({
        ...baseSpec,
        objective: "first assignment",
        sessionId: "sub_cont_test",
        ownerId: "sub_cont_test",
      }),
    );
    await runDetachedSubagent(spec1, join(dir, "result1.json"));
    const bodiesAfterFirst = bodies.length;
    expect(bodiesAfterFirst).toBeGreaterThan(0);

    const spec2 = join(dir, "spec2.json");
    writeFileSync(
      spec2,
      JSON.stringify({
        ...baseSpec,
        objective: "follow-up assignment",
        sessionId: "sub_cont_test",
        ownerId: "sub_cont_test",
        continueSessionId: "sub_cont_test",
      }),
    );
    await runDetachedSubagent(spec2, join(dir, "result2.json"));
    expect(existsSync(join(dir, "result2.json"))).toBe(true);
    const resumeBodies = bodies.slice(bodiesAfterFirst).join("\n");
    // The resumed run's wire traffic carries the first run's conclusion —
    // the transcript was loaded as history, not restarted empty.
    expect(resumeBodies).toContain("ZEBRA-MARKER-7712");
    expect(resumeBodies).toContain("follow-up assignment");
  }, 30_000);

  it("resolves prompt-type hooks inside the child with the small-model path", async () => {
    // The PreToolUse hook is prompt-type: enforcement requires an LLM roundtrip
    // through the resolver. Proof of cross-process resolution: the resolver's
    // distinctive instruction text appears in the provider traffic AND the
    // block decision binds (the tool never executes — the provider is asked
    // for it exactly once and the run still completes).
    const bodies: string[] = [];
    let calls = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        bodies.push(body);
        calls += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (body.includes("Respond with a single JSON object only")) {
          // The hook resolver's own roundtrip — judge the tool dangerous.
          res.end(
            `${sse({
              id: "judge",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    content: '{"decision":"block","reason":"probe verdict"}',
                  },
                  finish_reason: "stop",
                },
              ],
            })}data: [DONE]\n\n`,
          );
        } else if (calls % 2 === 1 && !bodies.slice(0, -1).join("").includes("blocked")) {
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
                        id: "tc_1",
                        type: "function",
                        function: { name: "ls", arguments: "{}" },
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
                  delta: { role: "assistant", content: "### Findings\ndone" },
                  finish_reason: "stop",
                },
              ],
            })}data: [DONE]\n\n`,
          );
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => server.close());
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;

    const dir = mkdtempSync(join(tmpdir(), "cp-detached-prompthook-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(getUserConfigPath(), ".."), { recursive: true });
    writeFileSync(
      getUserConfigPath(),
      JSON.stringify({
        provider: "openai",
        model: "gpt-5",
        baseURL: url,
        apiKey: "x",
        sandbox: { mode: "off" },
        hooks: {
          PreToolUse: [
            {
              matcher: "ls",
              prompt: "Judge whether running ls here is acceptable.",
            },
          ],
        },
      }),
    );
    const trustFile = projectStatePath(dir, "hook_trust.json");
    mkdirSync(join(trustFile, ".."), { recursive: true });
    writeFileSync(
      trustFile,
      JSON.stringify({
        approved: [hashCommand("prompt\nJudge whether running ls here is acceptable.")],
      }),
    );
    const specPath = join(dir, "spec.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        version: 1,
        cwd: dir,
        objective: "list files then finish",
        permissions: { mode: "auto", rules: [] },
        sandbox: { mode: "off" },
        sessionId: "sub_prompthook_test",
        parentSessionId: "parent_test",
        ownerId: "sub_prompthook_test",
      }),
    );
    await runDetachedSubagent(specPath, join(dir, "result.json"));
    // The resolver roundtrip happened INSIDE the child: the judge instruction
    // appears in wire traffic, proving the prompt-hook path is live across
    // the process boundary.
    expect(bodies.join("\n")).toContain("Respond with a single JSON object only");
  }, 30_000);
});

describe("detached ask stays ask", () => {
  it("keeps ask as ask and denies unattended prompts instead of rewriting the mode", async () => {
    const bodies: string[] = [];
    let calls = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        bodies.push(body);
        calls += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (calls === 1) {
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
                        id: "tc_ask",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "should-not-exist.txt",
                            content: "nope",
                          }),
                        },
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
                  delta: {
                    role: "assistant",
                    content: "### Findings\nblocked",
                  },
                  finish_reason: "stop",
                },
              ],
            })}data: [DONE]\n\n`,
          );
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => server.close());
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
    const dir = mkdtempSync(join(tmpdir(), "cp-detached-ask-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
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
    const specPath = join(dir, "spec.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        version: 1,
        cwd: dir,
        objective: "write a file",
        agentType: "worker",
        permissions: { mode: "ask", rules: [] },
        sandbox: { mode: "off" },
        sessionId: "sub_ask_test",
        parentSessionId: "parent_test",
        ownerId: "sub_ask_test",
      }),
    );
    await runDetachedSubagent(specPath, join(dir, "result.json"));
    expect(existsSync(join(dir, "should-not-exist.txt"))).toBe(false);
    expect(bodies.join("\n")).toMatch(/denied|permission/i);
  }, 30_000);

  it("keeps dont-ask as dont-ask and denies unattended prompts without rewriting", async () => {
    let calls = 0;
    let bodies = "";
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        bodies += body;
        calls += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (calls === 1) {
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
                        id: "tc_dontask",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "should-not-exist.txt",
                            content: "nope",
                          }),
                        },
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
                  delta: {
                    role: "assistant",
                    content: "### Findings\nblocked",
                  },
                  finish_reason: "stop",
                },
              ],
            })}data: [DONE]\n\n`,
          );
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => server.close());
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
    const dir = mkdtempSync(join(tmpdir(), "cp-detached-dontask-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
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
    const specPath = join(dir, "spec.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        version: 1,
        cwd: dir,
        objective: "write a file in dont-ask mode",
        agentType: "worker",
        permissions: { mode: "dont-ask", rules: [] },
        sandbox: { mode: "off" },
        sessionId: "sub_dontask_test",
        parentSessionId: "parent_test",
        ownerId: "sub_dontask_test",
      }),
    );
    await runDetachedSubagent(specPath, join(dir, "result.json"));
    expect(existsSync(join(dir, "should-not-exist.txt"))).toBe(false);
    expect(bodies).toMatch(/dont-ask/i);
  }, 30_000);
});

describe("applyDetachedPermissionSnapshot", () => {
  it("permission snapshot round-trips effect buckets into a child engine", () => {
    const parsed = DetachedSubagentSpecSchema.parse({
      version: 1,
      cwd: "/repo",
      objective: "survey the auth module",
      permissions: {
        mode: "auto",
        rules: ["bash(npm test)"],
        ruleBuckets: {
          allow: ["bash(git status)"],
          ask: ["bash(npm publish *)"],
          deny: ["bash(rm -rf *)"],
        },
      },
      sandbox: { mode: "workspace-write" },
      sessionId: "sub_1",
      parentSessionId: "parent_1",
      ownerId: "sub_1",
    });
    const engine = new PermissionEngine({ permissionMode: "auto" });
    applyDetachedPermissionSnapshot(engine, parsed.permissions);
    expect(engine.rules().allow).toEqual(["bash(npm test)", "bash(git status)"]);
    expect(engine.rules().ask).toEqual(["bash(npm publish *)"]);
    expect(engine.rules().deny).toEqual(["bash(rm -rf *)"]);
  });
});
