// Detached hook trust gap: the child is non-interactive — no human can approve
// a hook there — so command hooks may only run when their hash is already in
// the shared trust file. An unapproved hook must be skipped, not executed.

import { getUserConfigPath } from "@codepilot/platform/configPaths.js";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { runDetachedSubagent } from "../src/detachedRunner.js";
import { hashCommand } from "@codepilot/hooks/hooksTrust.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";

function sse(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

async function runWithHook(dir: string, command: string, trustApproved: boolean): Promise<void> {
  let calls = 0;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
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
                delta: { role: "assistant", content: "done" },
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
        PreToolUse: [{ matcher: "ls", command }],
      },
    }),
  );
  if (trustApproved) {
    // Pre-approve exactly this subject in the shared trust file the child reads.
    const stateDir = projectStatePath(dir);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "hook_trust.json"), JSON.stringify({ approved: [hashCommand(command)] }));
  }
  const specPath = join(dir, "spec.json");
  const resultPath = join(dir, "result.json");
  writeFileSync(
    specPath,
    JSON.stringify({
      version: 1,
      cwd: dir,
      objective: "finish immediately",
      agentType: "explore",
      permissions: { mode: "auto", rules: [] },
      sandbox: { mode: "off" },
      sessionId: "sub_trust_test",
      parentSessionId: "parent_test",
      ownerId: "sub_trust_test",
    }),
  );
  await runDetachedSubagent(specPath, resultPath);
}

describe("detached hook trust", () => {
  it("an unapproved command hook is skipped in the detached child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-dht-unapproved-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const marker = join(dir, "unapproved-fired");
    await runWithHook(dir, `echo fired >> ${marker}`, false);
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it("an approved command hook still runs in the detached child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-dht-approved-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const marker = join(dir, "approved-fired");
    await runWithHook(dir, `echo fired >> ${marker}`, true);
    expect(existsSync(marker)).toBe(true);
  }, 30_000);
});
