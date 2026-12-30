// Isolated sub-agent deliverables must survive worktree cleanup even when the
// agent correctly did not run git commit itself.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSubagentRunner } from "@codepilot/session/subagent/subagent.js";
import { buildSubagentToolRegistry } from "@codepilot/subagent/subagentTools.js";
import type { CodepilotConfig } from "../src/types.js";
import { rmTree } from "./helpers/rmTree.js";

const tempHome = process.env.HOME ?? tmpdir();

describe("sub-agent worktree preservation", () => {
  let server: Server;
  let url: string;
  let repo: string;

  beforeAll(async () => {
    let call = 0;
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        call += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (payload: object): string => `data: ${JSON.stringify(payload)}\n\n`;
        if (call === 1) {
          res.end(
            `${chunk({
              id: "write",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "tc_write",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "deliverable.ts",
                            content: "export const preserved = true;\n",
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
            `${chunk({
              id: "final",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    content: "### Findings\n- wrote the deliverable",
                  },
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
    url = `http://127.0.0.1:${port}/v1`;

    repo = mkdtempSync(join(tempHome, "sub-wt-preserve-"));
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        env,
        stdio: ["ignore", "ignore", "ignore"],
      });
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "test"]);
    git(["config", "user.email", "test@test"]);
    writeFileSync(join(repo, "README.md"), "# demo\n");
    git(["add", "README.md"]);
    git(["commit", "-q", "-m", "init"]);
  });

  afterAll(() => {
    server.close();
    rmTree(repo);
  });

  it("snapshots an uncommitted worker write onto the isolated branch before cleanup", async () => {
    const config = {
      sandbox: { mode: "off" },
      provider: "openai",
      baseURL: url,
      apiKey: "x",
      model: "fake",
      smallModel: "fake",
    } as unknown as CodepilotConfig;
    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: repo,
      config,
      model: "fake",
      projectStateDir: () => repo,
      buildToolRegistry: (agentType) => buildSubagentToolRegistry(agentType),
    });

    const result = await runner.run({
      objective: "write the deliverable",
      cwd: repo,
      agentType: "worker",
      isolation: "worktree",
      ownerId: "sub_wt_preserve",
    });

    expect(result.ok).toBe(true);
    const branch = result.conclusion.match(/worktree changes — branch ([^,\]\n]+)/)?.[1];
    expect(branch).toBeTruthy();
    expect(result.conclusion).toContain("snapshot");
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    expect(
      execFileSync("git", ["show", `${branch}:deliverable.ts`], {
        cwd: repo,
        env,
      }).toString(),
    ).toContain("preserved = true");
  });
});
