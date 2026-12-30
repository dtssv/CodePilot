// Full-chain integration: real core session (scripted OpenAI-compatible
// endpoint) + real protocol server + a test client that attaches as the
// desktop browser host. Asserts the daemon-side path unit tests cannot cover:
// session tool execution → backend selection → registry lookup → reverse RPC
// transport → command arrival at the attaching client, all in one piece.

import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Peer, PROTOCOL_VERSION, type RpcTransport } from "../src/rpc.js";
import { registerServer } from "../src/server.js";
import { removeTempTree } from "./tempTree.js";

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) removeTempTree(d);
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function sseToolCall(callId: string, name: string, args: unknown): string {
  return (
    sse({
      id: "tc",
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

function sseFinal(text: string): string {
  return (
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
    "data: [DONE]\n\n"
  );
}

/** First completion: browser_navigate tool call. Every later completion:
 * final text — the turn settles after the tool round-trip. */
async function fakeOpenAiNavigate(url: string): Promise<string> {
  let calls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(calls === 1 ? sseToolCall("c1", "browser_open", { url }) : sseFinal("done browsing"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
}

function writeHomeConfig(extra: Record<string, unknown>): void {
  const home = process.env.CODEPILOT_HOME!;
  mkdirSync(join(home, ".codepilot"), { recursive: true });
  writeFileSync(join(home, ".codepilot", "config.json"), JSON.stringify(extra));
}

function transportPair() {
  let open = true;
  const aBuf: string[] = [];
  const bBuf: string[] = [];
  const aWaiter: ((line: string | null) => void) | null = null;
  const bWaiter: ((line: string | null) => void) | null = null;
  const pump = (buf: string[], setW: (w: null) => void, getW: () => ((l: string | null) => void) | null) => (line: string | null) => {
    const w = getW();
    if (w) {
      setW(null);
      w(line);
    } else if (line !== null) buf.push(line);
  };
  let aw: ((l: string | null) => void) | null = null;
  let bw: ((l: string | null) => void) | null = null;
  const wakeA = (line: string | null) => {
    if (aw) {
      const w = aw;
      aw = null;
      w(line);
    } else if (line !== null) aBuf.push(line);
  };
  const wakeB = (line: string | null) => {
    if (bw) {
      const w = bw;
      bw = null;
      w(line);
    } else if (line !== null) bBuf.push(line);
  };
  void pump;
  void aWaiter;
  void bWaiter;
  const aTransport: RpcTransport = {
    write: (line) => {
      if (!open) throw new Error("a closed");
      wakeB(line.replace(/\n$/, ""));
    },
    readLine: () => (aBuf.length ? Promise.resolve(aBuf.shift()!) : open ? new Promise((r) => (aw = r)) : Promise.resolve(null)),
    close: () => wakeA(null),
  };
  const bTransport: RpcTransport = {
    write: (line) => {
      if (!open) throw new Error("b closed");
      wakeA(line.replace(/\n$/, ""));
    },
    readLine: () => (bBuf.length ? Promise.resolve(bBuf.shift()!) : open ? new Promise((r) => (bw = r)) : Promise.resolve(null)),
    close: () => wakeB(null),
  };
  return {
    aTransport,
    bTransport,
    closeAll: () => {
      open = false;
      wakeA(null);
      wakeB(null);
    },
  };
}

describe("browserHost full-chain integration", () => {
  it("a browser_open tool call reverse-requests openTab down the attached client connection", async () => {
    const targetUrl = "http://example.test/login";
    const endpoint = await fakeOpenAiNavigate(targetUrl);
    writeHomeConfig({
      provider: "openai",
      baseURL: endpoint,
      apiKey: "x",
      model: "claude-sonnet-4.5",
      smallModel: "claude-sonnet-4.5",
      turnRetries: 0,
      browser: { enabled: true },
    });
    const cwd = mkdtempSync(join(tmpdir(), "cp-bhint-"));
    dirs.push(cwd);

    const tp = transportPair();
    const serverPeer = new Peer({ transport: tp.aTransport, debug: false });
    const client = new Peer({ transport: tp.bTransport, debug: false });
    const handle = registerServer(serverPeer, { defaultCwd: cwd });
    try {
      await client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        cwd,
        permissionMode: "yolo",
        clientInfo: { name: "test", version: "0" },
      });

      // The client plays the desktop host: capture reverse commands, answer
      // them the way the real host executor would.
      const commands: Array<{ kind: string; tabId?: string; url?: string }> = [];
      client.onRequest("browserHost/command", (p: unknown) => {
        const params = p as {
          command: { kind: string; tabId?: string; url?: string };
        };
        commands.push(params.command);
        if (params.command.kind === "openTab") {
          return Promise.resolve({
            url: params.command.url ?? "about:blank",
            title: "",
          });
        }
        return Promise.resolve(null);
      });
      // Permission prompts never reach this test (yolo), but answer defensively.
      client.onRequest("permission/request", () => Promise.resolve({ decision: "allow" }));
      client.onRequest("question/request", () => Promise.resolve({}));
      const sessionEvents: Array<{ type?: string; detail?: string }> = [];
      client.onNotification("event", (p: unknown) => {
        const ev = (p as { event?: { type?: string } }).event ?? (p as { type?: string });
        const entry: { type?: string; detail?: string } = { type: ev?.type };
        if (ev?.type === "tool_result" || ev?.type === "tool_invocation") {
          entry.detail = JSON.stringify(ev).slice(0, 400);
        }
        sessionEvents.push(entry);
      });
      client.onNotification("session/usage", () => {});

      const { sessionId } = await client.request<{ sessionId: string }>("session/new", { cwd });
      await client.request("browserHost/attach", {
        sessionId,
        surface: "desktop",
        attachmentId: "att-1",
      });

      await client.request("prompt/send", {
        sessionId,
        text: "open the login page",
        displayAs: "/browser open the login page",
      });

      // The reverse command arrives when the tool executes mid-turn.
      const deadline = Date.now() + 30_000;
      while (commands.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (commands.length === 0) {
        process.stdout.write(`SESSION_EVENTS ${JSON.stringify(sessionEvents.map((e) => (e.detail ? `${e.type}:${e.detail}` : e.type)))}\n`);
      }
      expect(commands.length).toBeGreaterThan(0);
      // Lazy download capture configures itself before the first tab — the
      // openTab command may therefore be preceded by configureDownloads.
      const openTab = commands.find((c) => (c as { kind?: string }).kind === "openTab") as { url?: string } | undefined;
      expect(openTab).toBeDefined();
      expect(openTab?.url).toBe(targetUrl);
    } finally {
      await handle.dispose();
      tp.closeAll();
      await Promise.allSettled([serverPeer.close(), client.close()]);
    }
  }, 60_000);
});

describe("browserHost network event upstream integration", () => {
  it("a host-pushed network event notification travels wire → schema → registry fanout", async () => {
    const endpoint = await fakeOpenAiNavigate("http://example.test/");
    writeHomeConfig({
      provider: "openai",
      baseURL: endpoint,
      apiKey: "x",
      model: "claude-sonnet-4.5",
      smallModel: "claude-sonnet-4.5",
      turnRetries: 0,
      browser: { enabled: true },
    });
    const cwd = mkdtempSync(join(tmpdir(), "cp-bhnet-"));
    dirs.push(cwd);

    const tp = transportPair();
    const serverPeer = new Peer({ transport: tp.aTransport, debug: false });
    const client = new Peer({ transport: tp.bTransport, debug: false });
    const handle = registerServer(serverPeer, { defaultCwd: cwd });
    try {
      await client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        cwd,
        permissionMode: "yolo",
        clientInfo: { name: "test", version: "0" },
      });
      client.onRequest("browserHost/command", () => Promise.resolve(null));
      client.onRequest("permission/request", () => Promise.resolve({ decision: "allow" }));
      client.onRequest("question/request", () => Promise.resolve({}));
      client.onNotification("event", () => {});
      client.onNotification("session/usage", () => {});

      const { sessionId } = await client.request<{ sessionId: string }>("session/new", { cwd });
      await client.request("browserHost/attach", {
        sessionId,
        surface: "desktop",
        attachmentId: "att-net",
      });

      // Spy directly on the live registry channel — exactly where the lazy
      // backend would subscribe. Receiving the event here proves the entire
      // upstream segment: wire → schema validation → handler → registry fanout.
      const { browserHostChannel } = await import("@codepilot/core");
      const channel = browserHostChannel(sessionId);
      expect(channel, "attachment channel must be live after attach").toBeTruthy();
      const seen: Array<{ kind: string }> = [];
      channel!.onEvent((event) => {
        seen.push(event as { kind: string });
      });

      client.notify("browserHost/event", {
        sessionId,
        attachmentId: "att-net",
        event: {
          kind: "network",
          tabId: "t1",
          entry: {
            method: "GET",
            url: "http://x/api?token=\u2022",
            resourceType: "fetch",
            status: 200,
            durationMs: 5,
            ts: Date.now(),
          },
        },
      });
      const deadline = Date.now() + 3000;
      while (seen.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(seen.map((e) => e.kind)).toContain("network");
    } finally {
      tp.closeAll();
      handle.close();
    }
  });
});
