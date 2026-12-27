// cmdGoal full-path integration: the goal loop driving rounds against a
// scripted endpoint — completion marker detection, round-event NDJSON, and
// the closing result object.

import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cmdGoal } from "../src/cli/cliRunOneshot.js";

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function fakeOpenAiText(text: string): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        sse({
          id: "final",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: text },
              finish_reason: "stop",
            },
          ],
        }) +
          sse({
            id: "u",
            object: "chat.completion.chunk",
            choices: [],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          }) +
          "data: [DONE]\n\n",
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
}

function setupHome(url: string): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-cmdgoal-"));
  dirs.push(dir);
  const home = process.env.CODEPILOT_HOME!;
  mkdirSync(join(home, ".codepilot"), { recursive: true });
  writeFileSync(
    join(home, ".codepilot", "config.json"),
    JSON.stringify({
      provider: "openai",
      baseURL: url,
      apiKey: "x",
      model: "claude-sonnet-4.5",
      smallModel: "claude-sonnet-4.5",
      turnRetries: 0,
      sandbox: { mode: "off" },
    }),
  );
  return dir;
}

const originalOut = process.stdout.write.bind(process.stdout);
const originalErr = process.stderr.write.bind(process.stderr);

function capture(): { out: () => string; err: () => string } {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  process.stdout.write = ((c: string | Uint8Array) => {
    outChunks.push(String(c));
    return true;
  }) as never;
  process.stderr.write = ((c: string | Uint8Array) => {
    errChunks.push(String(c));
    return true;
  }) as never;
  return { out: () => outChunks.join(""), err: () => errChunks.join("") };
}

function restore() {
  process.stdout.write = originalOut;
  process.stderr.write = originalErr;
}

describe("cmdGoal full path against a scripted endpoint", () => {
  it("completion marker ends the loop and the result object reports completed", async () => {
    const url = await fakeOpenAiText("work done\n<goal_status>completed</goal_status>");
    const cwd = setupHome(url);
    const io = capture();
    let code: number;
    try {
      code = await cmdGoal(["do the thing"], {
        json: true,
        cwd,
        "max-rounds": "2",
      });
    } finally {
      restore();
    }
    expect(code).toBe(0);
    const lines = io.out().trim().split("\n").filter(Boolean);
    const result = JSON.parse(lines[lines.length - 1]!);
    expect(result.type).toBe("result");
    expect(result.status).toBe("completed");
  }, 30000);

  it("round events stream as NDJSON when machine format is requested", async () => {
    const url = await fakeOpenAiText("work done\n<goal_status>completed</goal_status>");
    const cwd = setupHome(url);
    const io = capture();
    let code: number;
    try {
      code = await cmdGoal(["do the thing"], {
        json: true,
        cwd,
        "max-rounds": "2",
      });
    } finally {
      restore();
    }
    expect(code).toBe(0);
    const types = io
      .out()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l).type);
    expect(types).toContain("round");
    expect(types[types.length - 1]).toBe("result");
  }, 30000);
});
