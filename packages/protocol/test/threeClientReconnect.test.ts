// Three protocol clients watching one live turn: each disconnects at a
// different event, then catch-up must rebuild the same event log as the
// client that stayed connected.

import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startWebSocketServer, type WebSocketServerHandle } from "../src/ws.js";
import { Peer, PROTOCOL_VERSION } from "../src/rpc.js";
import { WebSocketTransport } from "../src/wsTransport.js";
import { removeTempTree } from "./tempTree.js";

const dirs: string[] = [];
const servers: Server[] = [];
let handle: WebSocketServerHandle | undefined;

afterEach(async () => {
  await handle?.close().catch(() => {});
  handle = undefined;
  for (const d of dirs.splice(0)) removeTempTree(d);
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function scriptedOpenAi(): Promise<string> {
  let n = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      n += 1;
      const respond = () => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (n === 1) {
          res.end(
            sse({
              id: "t1",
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
                        id: "call_1",
                        type: "function",
                        function: {
                          name: "ls",
                          arguments: JSON.stringify({ path: "." }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            }) +
              sse({
                id: "u1",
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
          return;
        }
        res.end(
          sse({
            id: "final",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "listed" },
                finish_reason: "stop",
              },
            ],
          }) +
            sse({
              id: "u2",
              object: "chat.completion.chunk",
              choices: [],
              usage: {
                prompt_tokens: 8,
                completion_tokens: 2,
                total_tokens: 10,
              },
            }) +
            "data: [DONE]\n\n",
        );
      };
      void body;
      setTimeout(respond, 80);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
}

type Seen = { seq: number; type: string; instanceId: string };

async function connectClient(
  url: string,
  cwd: string,
): Promise<{
  peer: Peer;
  socket: WebSocket;
  seen: Seen[];
  close: () => void;
}> {
  const socket = new WebSocket(url, { origin: "http://127.0.0.1" });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  const peer = new Peer({ transport: new WebSocketTransport(socket) });
  const seen: Seen[] = [];
  peer.onNotification("event", (p: unknown) => {
    const row = p as {
      seq?: number;
      instanceId?: string;
      event?: { type?: string };
    };
    if (typeof row.seq === "number" && typeof row.event?.type === "string" && typeof row.instanceId === "string") {
      seen.push({
        seq: row.seq,
        type: row.event.type,
        instanceId: row.instanceId,
      });
    }
  });
  await peer.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    cwd,
    permissionMode: "yolo",
    clientInfo: { name: "reconnect-test", version: "0" },
  });
  return { peer, socket, seen, close: () => socket.close() };
}

async function waitFor<T>(pred: () => T | undefined, timeoutMs = 25_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = pred();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitFor timed out");
}

/** Wait until live notifications stop arriving: the prompt response can resolve
 * a tick before the last event notification is delivered over the socket. */
async function quiesce(seen: readonly Seen[], quietMs = 150, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let length = seen.length;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    if (seen.length !== length) {
      length = seen.length;
      quietSince = Date.now();
    } else if (Date.now() - quietSince >= quietMs) {
      return;
    }
  }
}

async function catchUp(client: { peer: Peer; seen: Seen[] }, sessionId: string, cursor: { instanceId: string; seq: number }): Promise<void> {
  const since = await client.peer.request<
    { sessionId: string; sinceSeq: number; instanceId: string },
    {
      events: Array<{ seq: number; event: { type: string } }>;
      currentSeq: number;
      reset: boolean;
      instanceId: string;
    }
  >("session/eventsSince", {
    sessionId,
    sinceSeq: cursor.seq,
    instanceId: cursor.instanceId,
  });
  if (since.reset) {
    const resumed = await client.peer.request<
      { sessionId: string },
      {
        events: Array<{ type: string }>;
        instanceId: string;
        currentSeq: number;
      }
    >("session/resume", { sessionId });
    client.seen.splice(
      0,
      client.seen.length,
      ...resumed.events.map((event, i) => ({
        seq: i + 1,
        type: event.type,
        instanceId: resumed.instanceId,
      })),
    );
    return;
  }
  for (const row of since.events) {
    if (!client.seen.some((s) => s.seq === row.seq)) {
      client.seen.push({
        seq: row.seq,
        type: row.event.type,
        instanceId: since.instanceId,
      });
    }
  }
}

describe("three-client reconnect equality", () => {
  it("TUI, web, and IDE catch-up to the uninterrupted event log", async () => {
    const baseURL = await scriptedOpenAi();
    const cwd = mkdtempSync(join(tmpdir(), "cp-three-reconnect-"));
    dirs.push(cwd);
    const home = process.env.CODEPILOT_HOME!;
    mkdirSync(join(home, ".codepilot"), { recursive: true });
    writeFileSync(
      join(home, ".codepilot", "config.json"),
      JSON.stringify({
        provider: "openai",
        baseURL,
        apiKey: "x",
        model: "claude-sonnet-4.5",
        smallModel: "claude-sonnet-4.5",
        turnRetries: 0,
        sandbox: { mode: "off" },
      }),
    );

    handle = await startWebSocketServer({
      port: 0,
      auth: "none",
      defaultCwd: cwd,
      allowedOrigins: ["*"],
      heartbeatMs: 0,
    } as never);

    const a = await connectClient(handle.url, cwd);
    const created = await a.peer.request<{ cwd: string }, { sessionId: string; instanceId: string }>("session/new", { cwd });
    const b = await connectClient(handle.url, cwd);
    const c = await connectClient(handle.url, cwd);
    await b.peer.request("session/resume", { sessionId: created.sessionId });
    await c.peer.request("session/resume", { sessionId: created.sessionId });

    const prompt = a.peer.request("prompt/send", {
      sessionId: created.sessionId,
      text: "list files",
    });

    await waitFor(() => (b.seen.some((e) => e.type === "tool_call") ? true : undefined));
    const bCursor = {
      instanceId: b.seen.at(-1)!.instanceId,
      seq: b.seen.at(-1)!.seq,
    };
    b.close();

    await waitFor(() => (c.seen.some((e) => e.type === "tool_result") ? true : undefined));
    const cCursor = {
      instanceId: c.seen.at(-1)!.instanceId,
      seq: c.seen.at(-1)!.seq,
    };
    c.close();

    await prompt;
    await quiesce(a.seen);

    const b2 = await connectClient(handle.url, cwd);
    await b2.peer.request("session/resume", { sessionId: created.sessionId });
    b2.seen.push(...b.seen);
    await catchUp(b2, created.sessionId, bCursor);

    const c2 = await connectClient(handle.url, cwd);
    await c2.peer.request("session/resume", { sessionId: created.sessionId });
    c2.seen.push(...c.seen);
    await catchUp(c2, created.sessionId, cCursor);

    const live = a.seen.map((e) => `${e.seq}:${e.type}`);
    expect(live.length).toBeGreaterThan(3);
    expect(b2.seen.map((e) => `${e.seq}:${e.type}`).sort()).toEqual([...live].sort());
    expect(c2.seen.map((e) => `${e.seq}:${e.type}`).sort()).toEqual([...live].sort());

    a.close();
    b2.close();
    c2.close();
  }, 90_000);
});
