// Streamable HTTP transport (MCP 2025-03-26+): POST-per-message; responses are
// `application/json` or `text/event-stream`. Session state rides the
// `mcp-session-id` header (assigned on `initialize`, echoed later, DELETE on
// `stop`); notifications get `202 Accepted` with an empty body. After
// `initialize`, every request carries the negotiated `MCP-Protocol-Version`.

import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from "node:https";
import { URL } from "node:url";
import { BaseJsonRpcClient } from "./mcp-jsonrpc.js";
import type { JsonRpcRequest, JsonRpcResponse } from "./mcp-jsonrpc.js";
import { parseSseResponse } from "./mcp-sse.js";
import type {
  McpHttpServerConfig,
  McpServerConfig,
  McpTransportContext,
} from "./mcp-types.js";
import {
  OAuthTransportHelper,
  type RawHttpResponse,
} from "./mcpOAuthTransport.js";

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

  constructor(
    public readonly serverName: string,
    private readonly config: McpHttpServerConfig,
    ctx?: McpTransportContext,
  ) {
    super();
    if (config.protocol === "2026-07-28") this.setProtocolMode("stateless");
    if (!config.url) throw new Error(`MCP HTTP server ${serverName}: url is required`);
    this.baseUrl = new URL(config.url);
    this.headers = { ...(config.headers ?? {}) };
 // OAuth is enabled if the host provided an openAuthUrl hook.
    this.oauth =
      ctx && ctx.openAuthUrl
        ? new OAuthTransportHelper(
            serverName,
            ctx.cwd,
            {
              oauthClientId: (config as McpServerConfig).oauthClientId,
              oauthClientSecret: (config as McpServerConfig).oauthClientSecret,
              oauthScopes: (config as McpServerConfig).oauthScopes,
            },
            ctx.openAuthUrl,
            config.url,
          )
        : null;
  }

  async stop(): Promise<void> {
    this.stopToolChangeListener();
    this.stopped = true;
    this.connected = false;
    this.failAllPending(new Error(`MCP ${this.serverName} stopped`));
    if (this.sessionId) {
 // Best-effort session termination.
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
  }

  protected override async ensureConnected(): Promise<void> {
    if (this.stopped || this.connected || !this.everStarted) return;
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = (async () => {
      process.stderr.write(`[mcp:${this.serverName}] connection lost — reconnecting\n`);
      this.sessionId = null;
      await this.handshakeAndDiscover();
      this.connected = true;
    })().finally(() => {
      this.reconnecting = null;
    });
    return this.reconnecting;
  }

  private async rawRequest(method: "DELETE"): Promise<void> {
    const isHttps = this.baseUrl.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const headers = await this.outboundHeaders();
    await new Promise<void>((resolve, reject) => {
      const req = reqFn(
        {
          method,
          hostname: this.baseUrl.hostname,
          port: this.baseUrl.port || (isHttps ? 443 : 80),
          path: this.baseUrl.pathname + this.baseUrl.search,
          headers,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve());
        }
      );
      req.on("error", reject);
      req.end();
    });
  }

  private async outboundHeaders(): Promise<Record<string, string>> {
    // Negotiated in `initialize` (BaseJsonRpcClient). Omitted before that and
    // for servers that reported no version — servers then assume 2025-03-26.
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

  private postJson(msg: JsonRpcRequest, extraHeaders?: Record<string, string>): Promise<void> {
    const isNotification = msg.method.startsWith("notifications/");
    const body = JSON.stringify(msg);
    return (async () => {
 // First attempt (with a cached token, if any).
      const res = await this.doPost(msg, body, isNotification, extraHeaders);
      if (res === null) return; // notification sent
 // 401 → OAuth flow + one retry.
      if (res.status === 401 && this.oauth) {
        const newToken = await this.oauth.handle401(res);
        if (newToken) {
          const retry = await this.doPost(msg, body, isNotification, extraHeaders);
          if (retry === null) return;
 // doPost leaves a 401 for us to handle — the retry still being refused
 // must fail the call instead of leaving it to the request timeout.
          if (retry.status === 401) {
            this.rejectPending(
              msg.id,
              new Error(`MCP ${this.serverName} HTTP 401 after OAuth: ${retry.body.slice(0, 300)}`),
            );
          }
          return;
        }
 // No token (OAuth failed, e.g. a PRM resource mismatch, or the server
 // sent no resource_metadata): surface it now, with the reason.
        const reason = this.oauth.lastError;
        this.rejectPending(
          msg.id,
          new Error(
            `MCP ${this.serverName} HTTP 401: ${reason ? `OAuth failed: ${reason}` : res.body.slice(0, 300)}`,
          ),
        );
        return;
      }
 // The response was already dispatched to onMessage inside doPost on
 // success; on failure the pending entry was rejected there. Nothing
 // more to do here.
    })().catch((err) => {
      this.rejectPending(msg.id, err instanceof Error ? err : new Error(String(err)));
    });
  }

  private rejectPending(id: string | number | undefined, err: Error): void {
    if (id === undefined || id === null) return;
    const p = this.pending.get(id);
    if (p) {
      this.pending.delete(id);
      p.reject(err);
    }
  }

 /** Perform a single POST. Returns the raw response on HTTP-level failure
 * (>=400), or null for notifications / successful dispatch (the response
 * body has already been fed to onMessage in the success case). */
  private async doPost(
    msg: JsonRpcRequest,
    body: string,
    isNotification: boolean,
    extraHeaders?: Record<string, string>,
  ): Promise<RawHttpResponse | null> {
    // Mirrored stateless headers are per-request; their names never collide
    // with transport or auth headers by design.
    const headers = { ...(await this.outboundHeaders()), ...extraHeaders };
    const isHttps = this.baseUrl.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const res: RawHttpResponse = await new Promise((resolve, reject) => {
      const req = reqFn(
        {
          method: "POST",
          hostname: this.baseUrl.hostname,
          port: this.baseUrl.port || (isHttps ? 443 : 80),
          path: this.baseUrl.pathname + this.baseUrl.search,
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Content-Length": Buffer.byteLength(body),
            ...headers,
          },
        },
        (r) => {
          const sid = r.headers["mcp-session-id"];
          if (typeof sid === "string" && sid) this.sessionId = sid;
          const chunks: Buffer[] = [];
          r.on("data", (c: Buffer) => chunks.push(c));
          r.on("end", () => {
            resolve({
              status: r.statusCode ?? 0,
              headers: r.headers as Record<string, string | string[] | undefined>,
              body: Buffer.concat(chunks).toString("utf-8"),
            });
          });
          r.on("error", reject);
        },
      );
      req.on("error", reject);
      req.write(body);
      req.end();
    });

 // Session id assignment/rotation (already done above; kept for clarity).
    const contentType = String(res.headers["content-type"] ?? "");
    const text = res.body;
    if (res.status >= 400) {
 // Surface 401 to the caller (OAuth retry path); reject other errors.
      if (res.status === 401 && this.oauth) {
        return res;
      }
      this.rejectPending(
        msg.id,
        new Error(`MCP ${this.serverName} HTTP ${res.status}: ${text.slice(0, 300)}`),
      );
      return res;
    }
    if (isNotification || res.status === 202) {
      return null;
    }
    if (contentType.includes("text/event-stream")) {
      for (const frame of parseSseResponse(text)) this.onMessage(frame);
    } else if (text.trim()) {
      try {
        this.onMessage(JSON.parse(text) as JsonRpcResponse);
      } catch {
        this.rejectPending(msg.id, new Error(`MCP ${this.serverName}: non-JSON response`));
      }
    }
    return null;
  }
}
