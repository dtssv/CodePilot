// Streamable HTTP transport (MCP 2025-03-26+): POST-per-message; responses are
// `application/json` or `text/event-stream`. Session state rides the
// `mcp-session-id` header (assigned on `initialize`, echoed later, DELETE on
// `stop`); notifications get `202 Accepted` with an empty body. After
// `initialize`, every request carries the negotiated `MCP-Protocol-Version`.
// SSE POST responses are consumed incrementally so a server can issue a
// reverse request on the same stream before the tools/call result. A stream
// that ends before that result is resumed with GET + Last-Event-ID after the
// advertised `retry` delay.

import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { URL } from "node:url";
import { BaseJsonRpcClient } from "./mcpJsonrpc.js";
import type { JsonRpcRequest, JsonRpcResponse } from "./mcpJsonrpc.js";
import { parseSseStream } from "./mcpSse.js";
import type { McpHttpServerConfig, McpServerConfig, McpTransportContext } from "./mcpTypes.js";
import type { OAuthTransportHelper, RawHttpResponse } from "./mcpOAuthTransport.js";
import { createTransportOAuth, rejectPendingEntry } from "./mcpHttpShared.js";

const DEFAULT_SSE_RETRY_MS = 3000;
const MAX_SSE_RESUMES = 8;

export class McpHttpClient extends BaseJsonRpcClient {
  private sessionId: string | null = null;
  private stopped = false;
  private everStarted = false;
  private reconnecting: Promise<void> | null = null;
  /** Cleared on transport failure so ensureConnected can re-handshake. */
  private connected = false;
  private readonly baseUrl: URL;
  private readonly headers: Record<string, string>;
  private readonly oauth: OAuthTransportHelper | null;
  private lastEventId: string | null = null;
  private sseRetryMs = DEFAULT_SSE_RETRY_MS;
  private getAbort: AbortController | null = null;
  private getStream: IncomingMessage | null = null;

  constructor(
    public readonly serverName: string,
    readonly config: McpHttpServerConfig,
    ctx?: McpTransportContext,
  ) {
    super();
    if (config.protocol === "2026-07-28") this.setProtocolMode("stateless");
    if (!config.url) throw new Error(`MCP HTTP server ${serverName}: url is required`);
    this.baseUrl = new URL(config.url);
    this.headers = { ...(config.headers ?? {}) };
    this.oauth = createTransportOAuth(serverName, config as McpServerConfig, ctx);
  }

  async stop(): Promise<void> {
    this.stopToolChangeListener();
    this.stopped = true;
    this.connected = false;
    this.getAbort?.abort();
    this.getAbort = null;
    this.getStream?.destroy();
    this.getStream = null;
    this.failAllPending(new Error(`MCP ${this.serverName} stopped`));
    if (this.sessionId) {
      await this.rawRequest("DELETE").catch(() => undefined);
      this.sessionId = null;
    }
  }

  protected override supportsHeaderMirroring(): boolean {
    return true;
  }

  protected sendFrame(msg: JsonRpcRequest, extraHeaders?: Record<string, string>): void {
    if (this.stopped) throw new Error(`MCP ${this.serverName} is stopped`);
    this.postJson(msg, extraHeaders).catch((err) => {
      this.connected = false;
      if (msg.id !== undefined && msg.id !== null) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          p.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  async start(): Promise<void> {
    if (this.stopped) throw new Error(`MCP ${this.serverName} already stopped`);
    await this.handshakeAndDiscover();
    this.everStarted = true;
    this.connected = true;
    this.openGetStream();
  }

  protected override async ensureConnected(): Promise<void> {
    if (this.stopped || this.connected || !this.everStarted) return;
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = (async () => {
      process.stderr.write(`[mcp:${this.serverName}] connection lost — reconnecting\n`);
      this.sessionId = null;
      this.getAbort?.abort();
      await this.handshakeAndDiscover();
      this.connected = true;
      this.openGetStream();
    })().finally(() => {
      this.reconnecting = null;
    });
    return this.reconnecting;
  }

  private openGetStream(): void {
    if (this.stopped || this.statelessMode) return;
    this.getAbort?.abort();
    const abort = new AbortController();
    this.getAbort = abort;
    void this.runGetStream(abort.signal).catch(() => undefined);
  }

  private async runGetStream(signal: AbortSignal): Promise<void> {
    while (!this.stopped && !signal.aborted) {
      try {
        const ended = await this.consumeGetSse(signal);
        if (!ended) return;
      } catch {
        if (this.stopped || signal.aborted) return;
      }
      await sleep(this.sseRetryMs, signal);
    }
  }

  private async consumeGetSse(signal: AbortSignal): Promise<boolean> {
    const res = await this.openHttp("GET", null, {
      Accept: "text/event-stream",
      ...(this.lastEventId ? { "Last-Event-ID": this.lastEventId } : {}),
    });
    this.getStream = res;
    if (res.statusCode === 405 || res.statusCode === 404) {
      res.resume();
      this.getStream = null;
      return false;
    }
    if ((res.statusCode ?? 0) >= 400) {
      res.resume();
      this.getStream = null;
      throw new Error(`MCP ${this.serverName} GET ${res.statusCode}`);
    }
    const sid = res.headers["mcp-session-id"];
    if (typeof sid === "string" && sid) this.sessionId = sid;
    for await (const frame of parseSseStream(res, signal)) {
      this.noteSseMeta(frame);
      this.dispatchSseData(frame.data);
    }
    res.destroy();
    return true;
  }

  private noteSseMeta(frame: { id?: string | undefined; retry?: number | undefined }): void {
    if (frame.id) this.lastEventId = frame.id;
    if (frame.retry !== undefined) this.sseRetryMs = frame.retry;
  }

  private dispatchSseData(data: string): void {
    if (!data.trim()) return;
    try {
      this.onMessage(JSON.parse(data) as JsonRpcResponse);
    } catch {
      /* ignore non-JSON frames */
    }
  }

  private async rawRequest(method: "DELETE"): Promise<void> {
    const res = await this.openHttp(method, null, {});
    res.resume();
    await new Promise<void>((resolve) => res.on("end", () => resolve()));
  }

  private async outboundHeaders(): Promise<Record<string, string>> {
    const out: Record<string, string> = {
      ...(this.protocolVersion ? { "MCP-Protocol-Version": this.protocolVersion } : {}),
      ...this.headers,
    };
    if (this.sessionId) out["mcp-session-id"] = this.sessionId;
    if (this.oauth) {
      await this.oauth.attachAuth(out);
    }
    return out;
  }

  private async openHttp(method: string, body: string | null, extra: Record<string, string>): Promise<IncomingMessage> {
    const headers = { ...(await this.outboundHeaders()), ...extra };
    const isHttps = this.baseUrl.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = reqFn(
        {
          method,
          hostname: this.baseUrl.hostname,
          port: this.baseUrl.port || (isHttps ? 443 : 80),
          path: this.baseUrl.pathname + this.baseUrl.search,
          headers: {
            ...(body !== null
              ? {
                  "Content-Type": "application/json",
                  "Content-Length": Buffer.byteLength(body),
                }
              : {}),
            ...headers,
          },
        },
        (res) => resolve(res),
      );
      req.on("error", reject);
      if (body !== null) req.write(body);
      req.end();
    });
  }

  private postJson(msg: JsonRpcRequest, extraHeaders?: Record<string, string>): Promise<void> {
    const isNotification = typeof msg.method === "string" && msg.method.startsWith("notifications/");
    const body = JSON.stringify(msg);
    return (async () => {
      const res = await this.doPost(msg, body, isNotification, extraHeaders);
      if (res === null) return;
      if ((res.status === 401 || res.status === 403) && this.oauth) {
        let current = res;
        for (let i = 0; i < 3 && (current.status === 401 || current.status === 403); i++) {
          const newToken = await this.oauth.handleAuthChallenge(current);
          if (!newToken) {
            const reason = this.oauth.lastError;
            this.rejectPending(
              msg.id,
              new Error(`MCP ${this.serverName} HTTP ${current.status}: ${reason ? `OAuth failed: ${reason}` : current.body.slice(0, 300)}`),
            );
            return;
          }
          const retry = await this.doPost(msg, body, isNotification, extraHeaders);
          if (retry === null) return;
          current = retry;
        }
        if (current.status === 401 || current.status === 403) {
          this.rejectPending(msg.id, new Error(`MCP ${this.serverName} HTTP ${current.status} after OAuth: ${current.body.slice(0, 300)}`));
        }
      }
    })().catch((err) => {
      this.rejectPending(msg.id, err instanceof Error ? err : new Error(String(err)));
    });
  }

  private rejectPending(id: string | number | undefined, err: Error): void {
    rejectPendingEntry(this.pending, id, err);
  }

  private async doPost(msg: JsonRpcRequest, body: string, isNotification: boolean, extraHeaders?: Record<string, string>): Promise<RawHttpResponse | null> {
    const incoming = await this.openHttp("POST", body, {
      Accept: "application/json, text/event-stream",
      ...extraHeaders,
    });
    const sid = incoming.headers["mcp-session-id"];
    if (typeof sid === "string" && sid) this.sessionId = sid;
    const status = incoming.statusCode ?? 0;
    const headers = incoming.headers as Record<string, string | string[] | undefined>;
    const contentType = String(incoming.headers["content-type"] ?? "");

    if (status >= 400) {
      const text = await readBody(incoming);
      const res: RawHttpResponse = { status, headers, body: text };
      if ((status === 401 || status === 403) && this.oauth) return res;
      const rpcError = parseJsonRpcError(text);
      if (rpcError) {
        this.onMessage(rpcError);
        return res;
      }
      this.rejectPending(msg.id, new Error(`MCP ${this.serverName} HTTP ${status}: ${text.slice(0, 300)}`));
      return res;
    }
    if (isNotification || status === 202) {
      incoming.resume();
      return null;
    }
    if (contentType.includes("text/event-stream")) {
      await this.consumePostSse(msg, incoming);
      return null;
    }
    const text = await readBody(incoming);
    if (text.trim()) {
      try {
        this.onMessage(JSON.parse(text) as JsonRpcResponse);
      } catch {
        this.rejectPending(msg.id, new Error(`MCP ${this.serverName}: non-JSON response`));
      }
    }
    return null;
  }

  private async consumePostSse(msg: JsonRpcRequest, stream: IncomingMessage): Promise<void> {
    const id = msg.id;
    let sawResponse = id === undefined || id === null;
    const watch = (data: string): void => {
      this.dispatchSseData(data);
      if (sawResponse || id === undefined || id === null) return;
      try {
        const parsed = JSON.parse(data) as JsonRpcResponse;
        if (parsed.id === id && (parsed.result !== undefined || parsed.error !== undefined)) {
          sawResponse = true;
        }
      } catch {
        /* ignore */
      }
    };

    for await (const frame of parseSseStream(stream)) {
      this.noteSseMeta(frame);
      watch(frame.data);
      if (sawResponse) return;
    }

    for (let attempt = 0; !sawResponse && attempt < MAX_SSE_RESUMES && !this.stopped; attempt++) {
      await sleep(this.sseRetryMs);
      const resumed = await this.openHttp("GET", null, {
        Accept: "text/event-stream",
        ...(this.lastEventId ? { "Last-Event-ID": this.lastEventId } : {}),
      });
      if ((resumed.statusCode ?? 0) >= 400) {
        resumed.resume();
        break;
      }
      for await (const frame of parseSseStream(resumed)) {
        this.noteSseMeta(frame);
        watch(frame.data);
        if (sawResponse) return;
      }
    }
    if (!sawResponse && id !== undefined && id !== null && this.pending.has(id)) {
      this.rejectPending(id, new Error(`MCP ${this.serverName}: SSE stream ended before a response`));
    }
  }
}

function parseJsonRpcError(text: string): JsonRpcResponse | null {
  try {
    const parsed = JSON.parse(text) as JsonRpcResponse;
    if (parsed && typeof parsed === "object" && parsed.error && parsed.id !== undefined) return parsed;
  } catch {
    /* not JSON-RPC */
  }
  return null;
}

function readBody(stream: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    stream.on("error", reject);
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
