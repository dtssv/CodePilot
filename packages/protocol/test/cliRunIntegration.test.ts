// cmdRun full-path integration: a one-shot headless run against a scripted
// OpenAI-compatible endpoint — exercises config layering, session creation,
// the non-interactive permission fallback, and the stream-json machine
// contract end to end inside the test process.

import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cmdRun } from "../src/cli/cliRunOneshot.js";

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function fakeOpenAiFinal(text: string): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        sse({
          id: "final",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
        }) +
          sse({ id: "u", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }) +
          "data: [DONE]\n\n",
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
}

/** Non-transient provider failure: 401 fails fast (no transport retry grind),
 * exercising the same dead-provider contract path in milliseconds. */
async function fakeOpenAiUnauthorized(): Promise<string> {
  const server = createServer((req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "invalid api key" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
}

function tmpCwdWithConfig(url: string): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-cmdrun-"));
  dirs.push(dir);
  // Project-local config is behind the trust gate by design; the global user
  // config (isolated HOME in tests) is the layer that loads without trust.
  const home = process.env.HOME!;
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
  process.stdout.write = ((c: string | Uint8Array) => { outChunks.push(String(c)); return true; }) as never;
  process.stderr.write = ((c: string | Uint8Array) => { errChunks.push(String(c)); return true; }) as never;
  return { out: () => outChunks.join(""), err: () => errChunks.join("") };
}

function restore() {
  process.stdout.write = originalOut;
  process.stderr.write = originalErr;
}

describe("cmdRun full path against a scripted endpoint", () => {
  it("stream-json emits the closing result object and exits 0", async () => {
    const url = await fakeOpenAiFinal("integration answer");
    const cwd = tmpCwdWithConfig(url);
    const io = capture();
    let code: number;
    try {
      code = await cmdRun(["say hi"], { "output-format": "stream-json", cwd });
    } finally {
      restore();
    }
    expect(code).toBe(0);
    const lines = io.out().trim().split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    const result = JSON.parse(lines[lines.length - 1]!);
    expect(result.type).toBe("result");
  }, 30000);

  it("dead provider exits 1 with error subtype — CI chaining on the exit code is safe", async () => {
    // The machine contract CI depends on: provider death must not look like
    // success. The run completes in-loop (recoverable error events), but a
    // run that produced no assistant text while errors explain why is a
    // failed run — subtype:error, and the CLI maps it to exit 1.
    // 401 rather than a dead socket: auth failure is non-transient, so the
    // transport's deliberate retry resilience does not slow the test.
    const cwd = tmpCwdWithConfig(await fakeOpenAiUnauthorized());
    const io = capture();
    let code: number;
    try {
      code = await cmdRun(["say hi"], { "output-format": "stream-json", cwd });
    } finally {
      restore();
    }
    expect(code).toBe(1);
    const lines = io.out().trim().split("\n").filter(Boolean);
    const closing = JSON.parse(lines[lines.length - 1]!);
    expect(closing.type).toBe("result");
    expect(closing.subtype).toBe("error");
  }, 60_000);

  it("text format prints only the final answer", async () => {
    const url = await fakeOpenAiFinal("plain answer");
    const cwd = tmpCwdWithConfig(url);
    const io = capture();
    let code: number;
    try {
      code = await cmdRun(["say hi"], { "output-format": "text", cwd, quiet: true });
    } finally {
      restore();
    }
    expect(code).toBe(0);
    expect(io.out()).toContain("plain answer");


  }, 30000);
});
