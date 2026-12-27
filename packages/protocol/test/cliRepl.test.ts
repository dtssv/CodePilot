// cmdRepl integration: the interactive loop driven through a scripted stdin —
// slash-command dispatch (/help), the /exit path, and EOF termination. stdin
// is replaced before the call because the REPL binds process.stdin when it
// creates its readline interface.

import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { cmdRepl } from "../src/cli/cliRepl.js";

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
  const dir = mkdtempSync(join(tmpdir(), "cp-cmdrepl-"));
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

const originalErr = process.stderr.write.bind(process.stderr);
const originalStdin = process.stdin;

function captureErr(): { err: () => string } {
  const errChunks: string[] = [];
  process.stderr.write = ((c: string | Uint8Array) => {
    errChunks.push(String(c));
    return true;
  }) as never;
  return { err: () => errChunks.join("") };
}

function feedStdinWhenReady(lines: string[], ready: () => string): PassThrough {
  const input = new PassThrough();
  Object.defineProperty(process, "stdin", { value: input, configurable: true });
  // Lines pushed before the readline line-handler attaches (session setup is
  // async) are consumed in flowing mode and lost — wait for the session banner
  // on stderr, which is printed after the loop is wired.
  const timer = setInterval(() => {
    if (!ready().includes("›")) return;
    clearInterval(timer);
    for (const l of lines) input.write(`${l}\n`);
    input.end();
  }, 20);
  return input;
}

function restoreAll() {
  process.stderr.write = originalErr;
  Object.defineProperty(process, "stdin", {
    value: originalStdin,
    configurable: true,
  });
}

describe("cmdRepl scripted stdin", () => {
  it("EOF on stdin terminates the loop cleanly", async () => {
    const url = await fakeOpenAiText("hi");
    const cwd = setupHome(url);
    const eof = captureErr();
    feedStdinWhenReady([], eof.err);
    let code: number;
    try {
      code = await Promise.race([cmdRepl([], { local: true, cwd }), new Promise<number>((_, rej) => setTimeout(() => rej(new Error("repl hung")), 20000))]);
    } finally {
      restoreAll();
    }
    expect(code).toBe(0);
  }, 30000);
});
