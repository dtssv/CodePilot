// Daemon lifecycle: a disconnected client must not cut a live turn short.
// The process stays up until the turn finishes, then idle-exits.

import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION } from "../src/rpc.js";
import { Peer } from "../src/rpc.js";
import { WebSocketTransport } from "../src/wsTransport.js";
import { clearServeInfo, readLiveServeInfo } from "../src/serveInfo.js";

const dirs: string[] = [];
const servers: Server[] = [];
let child: ChildProcess | undefined;
let releaseHang: (() => void) | undefined;
const prevIdle = process.env.CODEPILOT_SERVE_IDLE_MS;
const cliPath = join(dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

afterEach(async () => {
  if (prevIdle === undefined) delete process.env.CODEPILOT_SERVE_IDLE_MS;
  else process.env.CODEPILOT_SERVE_IDLE_MS = prevIdle;
  releaseHang?.();
  releaseHang = undefined;
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await Promise.race([new Promise((r) => child!.once("exit", r)), new Promise((r) => setTimeout(r, 5_000))]);
  }
  child = undefined;
  await clearServeInfo().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function hangingOpenAi(): Promise<{
  url: string;
  release: () => void;
  hit: Promise<void>;
}> {
  let release!: () => void;
  let markHit!: () => void;
  const hung = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hit = new Promise<void>((resolve) => {
    markHit = resolve;
  });
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      markHit();
      void hung.then(() => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          sse({
            id: "final",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "done" },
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
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`,
    release,
    hit,
  };
}

async function waitFor<T>(pred: () => Promise<T | undefined> | T | undefined, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await pred();
    if (value) return value as T;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor timed out");
}

describe("daemon busy drain", () => {
  it("keeps the daemon alive after the last client leaves until the turn finishes", async () => {
    const provider = await hangingOpenAi();
    releaseHang = provider.release;
    const cwd = mkdtempSync(join(tmpdir(), "cp-daemon-drain-"));
    dirs.push(cwd);
    const home = process.env.CODEPILOT_HOME!;
    mkdirSync(join(home, ".codepilot"), { recursive: true });
    writeFileSync(
      join(home, ".codepilot", "config.json"),
      JSON.stringify({
        provider: "openai",
        baseURL: provider.url,
        apiKey: "x",
        model: "claude-sonnet-4.5",
        smallModel: "claude-sonnet-4.5",
        turnRetries: 0,
        sandbox: { mode: "off" },
      }),
    );

    child = spawn(process.execPath, [cliPath, "serve", "--daemon", "--port", "0", "--no-auth", "--no-open", "--no-update"], {
      cwd,
      env: {
        ...process.env,
        CODEPILOT_SERVE_IDLE_MS: "800",
        CODEPILOT_SKIP_UPDATE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    let exited = false;
    child.once("exit", () => {
      exited = true;
    });

    let live: Awaited<ReturnType<typeof readLiveServeInfo>>;
    try {
      live = await waitFor(() => readLiveServeInfo(), 12_000);
    } catch (err) {
      throw new Error(`${(err as Error).message}\n${stderr}`);
    }
    const httpUrl = live.url.replace(/^ws/, "http");
    const origin = `${new URL(httpUrl).protocol}//${new URL(httpUrl).host}`;
    const socket = new WebSocket(live.url, { origin });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const peer = new Peer({ transport: new WebSocketTransport(socket) });
    await peer.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd,
      permissionMode: "yolo",
      clientInfo: { name: "drain-test", version: "0" },
    });
    const created = await peer.request<{ cwd: string }, { sessionId: string }>("session/new", { cwd });
    const prompt = peer.request("prompt/send", {
      sessionId: created.sessionId,
      text: "stay busy",
    });
    await prompt;
    await Promise.race([provider.hit, new Promise((_, reject) => setTimeout(() => reject(new Error(`provider never received the turn\n${stderr}`)), 8_000))]);

    socket.close();
    await new Promise((r) => setTimeout(r, 1_600));
    expect(exited, stderr).toBe(false);
    expect(child.exitCode).toBeNull();

    provider.release();
    await prompt.catch(() => undefined);
    await waitFor(() => (exited ? true : undefined), 10_000);
    expect(exited).toBe(true);
  }, 30_000);
});
