// PreToolUse enforcement inside in-process sub-agents: a user's blocking hook
// must bind delegated tool calls exactly as it binds main-session ones.

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createSubagentRunner } from "@codepilot/session/subagent/subagent.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import { writeHookScript } from "./helpers/hookScript.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { CodepilotConfig } from "../src/types.js";

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

describe("sub-agent PreToolUse enforcement", () => {
  const dirs: string[] = [];
  const servers: Server[] = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("a blocking PreToolUse hook prevents the delegated tool call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subhooks-"));
    dirs.push(dir);
    const marker = join(dir, "hook-fired");
    let executions = 0;

    let call = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        call += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (call === 1) {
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
                        function: { name: "probe_noop", arguments: "{}" },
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
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const registry = new ToolRegistry();
    registry.register({
      name: "probe_noop",
      description: "noop step probe",
      inputSchema: z.object({}),
      permission: "read",
      execute: async () => {
        executions += 1;
        return { content: "step done" };
      },
    });

    // Fires the marker (proof of firing) and exits 2 (the block signal).
    // The fragment is dialect-sensitive (`;` is no separator in cmd), so it
    // runs as a script file through sh.
    const hooks = new HookEngine(
      {
        PreToolUse: [
          {
            matcher: "probe_noop",
            command: writeHookScript(dir, "blocker.sh", `echo fired >> "${marker}"\nexit 2\n`).command,
          },
        ],
      },
      dir,
    );
    hooks.setTrustInert();

    const runner = createSubagentRunner({
      buildSystemPrompt: async () => ({
        staticPrefix: "",
        dynamicSuffix: "",
        full: "",
      }),
      cwd: dir,
      config: {
        provider: "openai",
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: "x",
        model: "gpt-5",
        smallModel: "gpt-5",
        turnRetries: 0,
      } as unknown as CodepilotConfig,
      model: "gpt-5",
      projectStateDir: () => dir,
      buildToolRegistry: () => registry,
      hooks,
    });
    const result = await runner.run({
      objective: "probe once",
      cwd: dir,
      ownerId: "sub_hooks",
    });
    expect(result.ok).toBe(true);
    expect(existsSync(marker)).toBe(true);
    // The hook fired — and the tool never executed: enforcement, not just observability.
    expect(executions).toBe(0);
  }, 15_000);
});
