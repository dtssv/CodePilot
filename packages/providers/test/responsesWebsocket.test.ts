import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { OpenAIProvider } from "../src/openai.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

type WsHandler = (socket: WebSocket, req: IncomingMessage) => void;

interface Recorded {
  upgrades: number;
  posts: number;
  wsPayloads: Array<Record<string, unknown>>;
  httpPayloads: Array<Record<string, unknown>>;
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

function textOf(events: StreamEvent[]): string {
  return events
    .filter((e) => e.kind === "text_delta")
    .map((e) => (e as { text: string }).text)
    .join("");
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function writeSse(res: ServerResponse, text: string, id: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `event: response.output_text.delta\ndata: ${JSON.stringify({ delta: text })}\n\n` +
      `event: response.completed\ndata: ${JSON.stringify({ response: { id, usage: { input_tokens: 3, output_tokens: 1 } } })}\n\n`,
  );
  res.end();
}

function sendWsTurn(socket: WebSocket, text: string, id: string): void {
  socket.send(JSON.stringify({ type: "response.created", response: { id } }));
  socket.send(JSON.stringify({ type: "response.output_text.delta", delta: text }));
  socket.send(
    JSON.stringify({
      type: "response.completed",
      response: { id, usage: { input_tokens: 3, output_tokens: 1 } },
    }),
  );
}

async function listen(opts: { websocket?: boolean; onWs?: WsHandler; httpText?: string }): Promise<{
  baseURL: string;
  recorded: Recorded;
  close: () => Promise<void>;
}> {
  const recorded: Recorded = {
    upgrades: 0,
    posts: 0,
    wsPayloads: [],
    httpPayloads: [],
  };
  const server = createServer(async (req, res) => {
    if (req.method === "POST" && req.url?.endsWith("/responses")) {
      recorded.posts += 1;
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      recorded.httpPayloads.push(body);
      writeSse(res, opts.httpText ?? "http-ok", "resp-http");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  let wss: WebSocketServer | undefined;
  if (opts.websocket) {
    wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      recorded.upgrades += 1;
      wss!.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data) => {
          recorded.wsPayloads.push(JSON.parse(String(data)) as Record<string, unknown>);
        });
        opts.onWs?.(ws, req);
      });
    });
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no listen address");
  return {
    baseURL: `http://127.0.0.1:${addr.port}/v1`,
    recorded,
    close: () =>
      new Promise((resolve, reject) => {
        for (const client of wss?.clients ?? []) client.terminate();
        wss?.close();
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function provider(baseURL: string, extra: ConstructorParameters<typeof OpenAIProvider>[0] = {}) {
  return new OpenAIProvider({
    apiKey: "k",
    apiStyle: "responses",
    baseURL,
    maxRetries: 0,
    ...extra,
  });
}

describe("Responses WebSocket transport", () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (closers.length) await closers.pop()!();
  });

  it("continues on the socket and records TTFT plus uplink bytes", async () => {
    const srv = await listen({
      websocket: true,
      onWs: (socket) => {
        let turn = 0;
        socket.on("message", () => {
          turn += 1;
          sendWsTurn(socket, turn === 1 ? "one" : "two", `resp-${turn}`);
        });
      },
    });
    closers.push(srv.close);
    const p = provider(srv.baseURL);
    const first = await collect(
      p.stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      }),
    );
    expect(textOf(first)).toBe("one");
    const firstStats = p.lastResponsesTransport;
    expect(firstStats?.transport).toBe("websocket");
    expect(firstStats?.ttftMs).toBeGreaterThanOrEqual(0);
    expect(firstStats?.uplinkBytes).toBeGreaterThan(0);
    expect(firstStats?.continued).toBe(false);

    const second = await collect(
      p.stream({
        model: "gpt-5",
        messages: [
          { role: "user", content: [{ type: "text", text: "hello" }] },
          { role: "assistant", content: [{ type: "text", text: "one" }] },
          { role: "user", content: [{ type: "text", text: "again" }] },
        ],
      }),
    );
    expect(textOf(second)).toBe("two");
    expect(srv.recorded.upgrades).toBe(1);
    expect(srv.recorded.posts).toBe(0);
    expect(srv.recorded.wsPayloads[1]?.previous_response_id).toBe("resp-1");
    expect(Array.isArray(srv.recorded.wsPayloads[1]?.input)).toBe(true);
    expect((srv.recorded.wsPayloads[1]?.input as unknown[] | undefined)?.length ?? 0).toBeLessThan(
      ((srv.recorded.wsPayloads[0]?.input as unknown[] | undefined)?.length ?? 0) + 2,
    );
    expect(p.lastResponsesTransport?.continued).toBe(true);
    expect(p.lastResponsesTransport?.uplinkBytes).toBeLessThan(firstStats!.uplinkBytes + 400);
    expect(p.lastResponsesTransport?.ttftMs).toBeGreaterThanOrEqual(0);
  });

  it("falls back to HTTP after a disconnect before the first event", async () => {
    const srv = await listen({
      websocket: true,
      onWs: (socket) => {
        socket.close();
      },
    });
    closers.push(srv.close);
    const p = provider(srv.baseURL);
    const events = await collect(
      p.stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      }),
    );
    expect(textOf(events)).toBe("http-ok");
    expect(srv.recorded.posts).toBe(1);
    expect(p.lastResponsesTransport?.transport).toBe("http");
    expect(p.lastResponsesTransport?.fallbackReason).toBe("disconnect");
    expect(p.lastResponsesTransport?.ttftMs).toBeGreaterThanOrEqual(0);
    expect(p.lastResponsesTransport?.uplinkBytes).toBeGreaterThan(0);
  });

  it("fully resends after continuation expiry", async () => {
    const srv = await listen({
      websocket: true,
      onWs: (socket) => {
        socket.on("message", (data) => {
          const body = JSON.parse(String(data)) as Record<string, unknown>;
          if (body.previous_response_id) {
            socket.send(
              JSON.stringify({
                type: "error",
                error: {
                  code: "previous_response_not_found",
                  message: "Previous response was not found",
                },
              }),
            );
            return;
          }
          sendWsTurn(socket, body.previous_response_id ? "bad" : "resent", "resp-full");
        });
      },
    });
    closers.push(srv.close);
    const p = provider(srv.baseURL);
    await collect(
      p.stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      }),
    );
    const second = await collect(
      p.stream({
        model: "gpt-5",
        messages: [
          { role: "user", content: [{ type: "text", text: "hello" }] },
          { role: "assistant", content: [{ type: "text", text: "resent" }] },
          { role: "user", content: [{ type: "text", text: "again" }] },
        ],
      }),
    );
    expect(textOf(second)).toBe("resent");
    const last = srv.recorded.wsPayloads.at(-1);
    expect(last?.previous_response_id).toBeUndefined();
    expect(srv.recorded.posts).toBe(0);
  });

  it("falls back to HTTP when the request exceeds the message cap", async () => {
    const srv = await listen({
      websocket: true,
      onWs: (socket) => {
        socket.on("message", () => sendWsTurn(socket, "ws", "resp-ws"));
      },
    });
    closers.push(srv.close);
    const p = provider(srv.baseURL, { responsesWsMaxMessageBytes: 32 });
    const events = await collect(
      p.stream({
        model: "gpt-5",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "hello oversized" }],
          },
        ],
      }),
    );
    expect(textOf(events)).toBe("http-ok");
    expect(srv.recorded.wsPayloads).toHaveLength(0);
    expect(srv.recorded.posts).toBe(1);
    expect(p.lastResponsesTransport?.fallbackReason).toBe("oversized");
  });

  it("falls back to HTTP when the server does not upgrade", async () => {
    const srv = await listen({ websocket: false });
    closers.push(srv.close);
    const p = provider(srv.baseURL);
    const events = await collect(
      p.stream({
        model: "gpt-5",
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      }),
    );
    expect(textOf(events)).toBe("http-ok");
    expect(srv.recorded.posts).toBe(1);
    expect(p.lastResponsesTransport?.transport).toBe("http");
    expect(p.lastResponsesTransport?.fallbackReason).toBe("unsupported");
  });
});
