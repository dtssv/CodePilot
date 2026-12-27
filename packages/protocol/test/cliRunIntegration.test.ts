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

/** Non-transient provider failure: 401 fails fast (no transport retry grind),
 * exercising the same dead-provider contract path in milliseconds. */
async function fakeOpenAiUnauthorized(): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "invalid api key" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
}

/** One written response per request, chosen by request ordinal — for
 * multi-turn scripts where the second answer depends on the tool result. */
async function fakeOpenAiScripted(respond: (requestIndex: number, body: string) => string): Promise<string> {
  let n = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      n += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(respond(n, body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
}

function sseText(id: string, text: string, finish = "stop"): string {
  return (
    sse({
      id,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: text },
          finish_reason: finish,
        },
      ],
    }) +
    sse({
      id: "u",
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }) +
    "data: [DONE]\n\n"
  );
}

function sseToolCall(id: string, callId: string, name: string, args: unknown): string {
  return (
    sse({
      id,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    }) +
    sse({
      id: "u",
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }) +
    "data: [DONE]\n\n"
  );
}

function tmpCwdWithConfig(url: string, extra?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-cmdrun-"));
  dirs.push(dir);
  // Project-local config is behind the trust gate by design; the global user
  // config (isolated HOME in tests) is the layer that loads without trust.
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
      ...(extra ?? {}),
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

  it("dead provider exits 5 (model error) with error subtype — CI chaining on the exit code is safe", async () => {
    // The machine contract CI depends on: provider death must not look like
    // success. The run completes in-loop (recoverable error events), but a
    // run that produced no assistant text while errors explain why is a
    // failed run — subtype:error, and the provider failureKind on the sealed
    // attempts classifies the exit as model-originated (table entry 5).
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
    expect(code).toBe(5);
    const lines = io.out().trim().split("\n").filter(Boolean);
    const closing = JSON.parse(lines[lines.length - 1]!);
    expect(closing.type).toBe("result");
    expect(closing.subtype).toBe("error");
    expect(closing.exit_code).toBe(5);
  }, 60_000);

  it("budget exhaustion exits 3 even when partial output exists", async () => {
    // maxTotalTokens below the first turn's usage: the circuit breaker trips
    // at the turn boundary, the durable budget_exceeded frame is the
    // truncating cause, and the table makes that programmatically distinct
    // from both success and failure.
    // The gate is evaluated at the turn boundary (turn > 0), so the run must
    // cross one: first turn is a tool call, the breaker trips before turn two.
    const url = await fakeOpenAiScripted((n) =>
      n === 1
        ? sseToolCall("tc", "call_1", "write_file", {
            path: "out.txt",
            content: "x",
          })
        : sseText("final", "done"),
    );
    const cwd = tmpCwdWithConfig(url, { maxTotalTokens: 1 });
    const _io = capture();
    let code: number;
    try {
      code = await cmdRun(["say hi"], { "output-format": "stream-json", cwd });
    } finally {
      restore();
    }
    expect(code).toBe(3);
  }, 30_000);

  it("permission-blocked run exits 4: denial on record, no output produced", async () => {
    // The model's only move is a write the non-interactive fallback must
    // deny; its second turn comes back empty. Nothing produced + denial on
    // record is the blocked-run signature — distinct from a dead provider (5)
    // and from a model that merely had nothing to say (0).
    const url = await fakeOpenAiScripted((n) =>
      n === 1
        ? sseToolCall("tc", "call_1", "write_file", {
            path: "out.txt",
            content: "x",
          })
        : sseText("empty", ""),
    );
    const cwd = tmpCwdWithConfig(url);
    const _io = capture();
    let code: number;
    try {
      code = await cmdRun(["write the file"], {
        "output-format": "stream-json",
        cwd,
        "permission-mode": "ask",
      });
    } finally {
      restore();
    }
    expect(code).toBe(4);
  }, 30_000);

  it("invalid --output-schema exits 2 before creating a session", async () => {
    const io = capture();
    let code: number;
    try {
      code = await cmdRun(["say hi"], {
        "output-schema": "not-json",
        cwd: tmpdir(),
      });
    } finally {
      restore();
    }
    expect(code).toBe(2);
    expect(io.err()).toMatch(/output-schema/);
  });

  it("forwards --output-schema on the provider request", async () => {
    let body = "";
    const server = createServer((req, res) => {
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
                delta: { role: "assistant", content: '{"ok":true}' },
                finish_reason: "stop",
              },
            ],
          }) +
            sse({
              id: "u",
              object: "chat.completion.chunk",
              choices: [],
              usage: {
                prompt_tokens: 5,
                completion_tokens: 3,
                total_tokens: 8,
              },
            }) +
            "data: [DONE]\n\n",
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
    const cwd = tmpCwdWithConfig(url);
    const io = capture();
    let code: number;
    try {
      code = await cmdRun(["say hi"], {
        "output-format": "json",
        cwd,
        "output-schema": '{"name":"answer","schema":{"type":"object","properties":{"ok":{"type":"boolean"}}}}',
      });
    } finally {
      restore();
    }
    expect(code).toBe(0);
    expect(body).toContain('"name":"answer"');
    expect(body).toContain("response_format");
    const result = JSON.parse(io.out().trim().split("\n").filter(Boolean).at(-1)!);
    expect(result.session_id).toBeTruthy();
  }, 30000);

  it("--resume continues the same session id", async () => {
    const url = await fakeOpenAiFinal("first");
    const cwd = tmpCwdWithConfig(url);
    const io = capture();
    let first: { session_id: string };
    try {
      const code = await cmdRun(["say hi"], { "output-format": "json", cwd });
      expect(code).toBe(0);
      first = JSON.parse(io.out().trim().split("\n").filter(Boolean).at(-1)!);
    } finally {
      restore();
    }
    const io2 = capture();
    try {
      const code = await cmdRun(["again"], {
        "output-format": "json",
        cwd,
        resume: first!.session_id,
      });
      expect(code).toBe(0);
      const second = JSON.parse(io2.out().trim().split("\n").filter(Boolean).at(-1)!);
      expect(second.session_id).toBe(first!.session_id);
    } finally {
      restore();
    }
  }, 30000);

  it("text format prints only the final answer", async () => {
    const url = await fakeOpenAiFinal("plain answer");
    const cwd = tmpCwdWithConfig(url);
    const io = capture();
    let code: number;
    try {
      code = await cmdRun(["say hi"], {
        "output-format": "text",
        cwd,
        quiet: true,
      });
    } finally {
      restore();
    }
    expect(code).toBe(0);
    expect(io.out()).toContain("plain answer");
  }, 30000);
});
