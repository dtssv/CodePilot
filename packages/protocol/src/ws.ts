/**
 * WebSocket transport for the headless protocol (JSON-RPC 2.0 over WS).
 * Each connection gets its own `Peer` + server. Security defaults:
 * loopback-only bind, random bearer token, `Origin` allowlist.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";

import {
  killAllJobs,
  loadConfig,
  redeemRemotePairing,
  resolveRemoteGrant,
  type CodepilotConfig,
  type RemoteGrant,
} from "@codepilot/core";
import { PublishStore } from "@codepilot/core";
import { createGatewayHandler } from "./gateway/server.js";
import { Peer, type RpcTransport } from "./rpc.js";
import { registerServer, type ServerHandle, type ServerOptions } from "./server.js";

export interface WebSocketBackpressureOptions {
  /** Maximum frames waiting for the socket's current send to flush. Default 4096. */
  maxQueuedMessages?: number;
  /**
   * Soft maximum bytes waiting for the socket's current send to flush. Default
   * 4 MiB. One oversized frame is admitted so a large legitimate response is
   * not undeliverable; the next queued frame trips overflow.
   */
  maxQueuedBytes?: number;
}

type OutboundFrame = {
  payload: string;
  bytes: number;
  resolve: () => void;
  reject: (err: Error) => void;
};

const DEFAULT_MAX_QUEUED_MESSAGES = 4096;
const DEFAULT_MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const WRITE_STALL_MS = 60_000;

/**
 * `RpcTransport` over a single WebSocket. Wire stays NDJSON-shaped: `Peer`
 * writes one JSON doc per `write` (trailing newline stripped — WS frames
 * messages); inbound is split on newlines so batched frames still work.
 *
 * Outbound writes are serialized and bounded. A slow consumer can therefore
 * use at most one in-flight frame plus `maxQueuedMessages` frames or
 * `maxQueuedBytes` of ordinary pending frames; overflow drops the connection
 * explicitly instead of growing daemon memory without bound. Reconnect+resume
 * is the recovery path.
 */
export class WebSocketTransport implements RpcTransport {
  private readonly queue: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private ended = false;
  private readonly outbound: OutboundFrame[] = [];
  private outboundBytes = 0;
  private inflight: OutboundFrame | null = null;
  private outboundError: Error | null = null;
  private writeStallTimer: NodeJS.Timeout | null = null;
  private writeStallBaseline = 0;
  private readonly maxQueuedMessages: number;
  private readonly maxQueuedBytes: number;

  constructor(
    private readonly socket: WebSocket,
    backpressure: WebSocketBackpressureOptions = {},
  ) {
    this.maxQueuedMessages = backpressure.maxQueuedMessages ?? DEFAULT_MAX_QUEUED_MESSAGES;
    this.maxQueuedBytes = backpressure.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
    socket.on("message", (data: unknown, isBinary?: boolean) => {
 // Binary frames are not part of the protocol; ignoring them keeps a
 // stray frame from desynchronising the JSON-RPC stream.
      if (isBinary) return;
      this.push(toText(data));
    });
    socket.on("close", () => {
      this.failOutbound(new Error("websocket closed"), false);
      this.end();
    });
    socket.on("error", () => {
      this.failOutbound(new Error("websocket error"), false);
      this.end();
    });
  }

  write(line: string): Promise<void> {
    if (this.ended || this.outboundError) {
      return Promise.reject(this.outboundError ?? new Error("websocket transport closed"));
    }
    const payload = line.endsWith("\n") ? line.slice(0, -1) : line;
    const frame: OutboundFrame = {
      payload,
      bytes: Buffer.byteLength(payload),
      resolve: () => undefined,
      reject: () => undefined,
    };
    const written = new Promise<void>((resolve, reject) => {
      frame.resolve = resolve;
      frame.reject = reject;
    });
    this.outbound.push(frame);
    this.outboundBytes += frame.bytes;
    if (
      this.outbound.length > this.maxQueuedMessages ||
      (this.outbound.length > 1 && this.outboundBytes > this.maxQueuedBytes)
    ) {
      this.failOutbound(new Error("websocket outbound queue overflow"), true);
      return written;
    }
    this.pumpOutbound();
    return written;
  }

  readLine(): Promise<string | null> {
    const next = this.queue.shift();
    if (next !== undefined) return Promise.resolve(next);
    if (this.ended) return Promise.resolve(null);
    if (this.waiter) return Promise.reject(new Error("readLine re-entered"));
    return new Promise<string | null>((resolve) => {
      this.waiter = resolve;
    });
  }

  close(): void {
    if (this.ended) return;
    this.failOutbound(new Error("websocket transport closed"), false);
    this.end();
    try {
      this.socket.close(1000, "server closing");
    } catch {
 /* already gone */
    }
  }

  private pumpOutbound(): void {
    if (this.inflight || this.outboundError || this.outbound.length === 0) return;
    const frame = this.outbound.shift()!;
    this.outboundBytes -= frame.bytes;
    this.inflight = frame;
    const complete = (err?: Error | null): void => {
      this.clearWriteStall();
      if (this.inflight === frame) this.inflight = null;
      if (err) {
        frame.reject(err);
        this.failOutbound(err, true);
        return;
      }
      frame.resolve();
      this.pumpOutbound();
    };
    try {
      this.socket.send(frame.payload, (err?: Error) => complete(err ?? null));
      if (this.inflight === frame) this.watchWriteStall(frame);
    } catch (err) {
      complete(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private watchWriteStall(frame: OutboundFrame): void {
    this.clearWriteStall();
    this.writeStallBaseline = this.socket.bufferedAmount;
    const check = (): void => {
      if (this.inflight !== frame || this.outboundError) return;
      const held = this.socket.bufferedAmount;
      if (held >= this.writeStallBaseline) {
        this.failOutbound(new Error("websocket outbound write stalled"), true);
        return;
      }
      this.writeStallBaseline = held;
      this.writeStallTimer = setTimeout(check, WRITE_STALL_MS);
      this.writeStallTimer.unref?.();
    };
    this.writeStallTimer = setTimeout(check, WRITE_STALL_MS);
    this.writeStallTimer.unref?.();
  }

  private clearWriteStall(): void {
    if (!this.writeStallTimer) return;
    clearTimeout(this.writeStallTimer);
    this.writeStallTimer = null;
  }

  private failOutbound(err: Error, terminateSocket: boolean): void {
    this.clearWriteStall();
    if (!this.outboundError) this.outboundError = err;
    const failure = this.outboundError;
    if (this.inflight) {
      this.inflight.reject(failure);
      this.inflight = null;
    }
    for (const frame of this.outbound.splice(0)) {
      frame.reject(failure);
    }
    this.outboundBytes = 0;
    if (terminateSocket) {
      // A close frame would wait behind the very bytes the peer is not reading.
      try {
        this.socket.terminate();
      } catch {
        /* already gone */
      }
    }
  }

  private push(text: string): void {
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      this.queue.push(line);
    }
    this.drain();
  }

  private drain(): void {
    if (!this.waiter) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    const w = this.waiter;
    this.waiter = null;
    w(next);
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
 // Deliver anything already buffered first; the waiter only learns about
 // EOF once the queue is empty.
    this.drain();
    if (this.waiter && this.queue.length === 0) {
      const w = this.waiter;
      this.waiter = null;
      w(null);
    }
  }
}

function toText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return String(data);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface WebSocketServerOptions extends ServerOptions {
 /** Port to listen on. 0 picks a free one (read it back from the handle). */
  port?: number;
 /** Interface to bind. Default `127.0.0.1` — see the security notes above. */
  host?: string;
 /**
  * Host to ADVERTISE in the handle's `host`/`url` when it must differ from the
  * bind `host` (e.g. bind `0.0.0.0` for LAN but advertise `127.0.0.1` so
  * loopback-only discovery keeps working). Defaults to `host`.
  */
  advertiseHost?: string;
 /**
 * Shared secret every upgrade must present, as `?token=<t>` or
 * `Authorization: Bearer <t>`. Generated randomly when omitted. Set
 * `auth: "none"` to disable the check entirely (tests / trusted networks).
 */
  token?: string;
  auth?: "token" | "none";
 /**
 * Extra browser origins allowed (localhost + 127.0.0.1 are always allowed).
 * `"*"` accepts any origin — that removes the only defence against a
 * malicious page, so pair it with `auth: "token"` and a guarded token.
 */
  allowedOrigins?: string[];
 /** Ping interval in ms for dropping dead sockets. Default 30_000; 0 disables. */
  heartbeatMs?: number;
 /**
 * Refuse connections beyond this many concurrent clients. Each client can
 * start its own agent loops, so this is a resource bound, not politeness.
 * Default 16.
 */
  maxConnections?: number;
 /** Called whenever a client connects or disconnects (for CLI logging). */
  onConnection?: (info: { count: number; remote?: string }) => void;
 /**
  * Optional static asset dir for the web SPA. Served with SPA fallback
  * (extensionless → `index.html`); traversal outside root rejected. Static
  * GETs aren't token-gated (the token gates the WS handshake).
  */
  staticRoot?: string;
}

export interface WebSocketServerHandle {
 /** The bound port (useful when `port: 0` was requested). */
  readonly port: number;
  readonly host: string;
 /** The token clients must present, or undefined when auth is disabled. */
  readonly token?: string;
 /** `ws://host:port` plus the token query when auth is enabled. */
  readonly url: string;
 /** Number of live client connections. */
  connectionCount(): number;
 /** Stop listening and tear down every connection's sessions. */
  close(): Promise<void>;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_MAX_CONNECTIONS = 16;

/**
 * Start an HTTP server that accepts WebSocket upgrades and (when `staticRoot`
 * is set) serves the web SPA over plain GET. What gates a connection is the
 * origin + token check in {@link checkUpgrade}.
 */
export async function startWebSocketServer(
  opts: WebSocketServerOptions = {},
): Promise<WebSocketServerHandle> {
  const host = opts.host ?? DEFAULT_HOST;
  const authMode = opts.auth ?? "token";
  const token =
    authMode === "none" ? undefined : opts.token ?? randomBytes(24).toString("hex");
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const maxConnections = opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS;

  const staticRoot = opts.staticRoot ? resolve(opts.staticRoot) : undefined;

  // The model gateway rides on this listener: one port, one token story. Config
  // is re-read per request inside the handler so provider edits apply live.
  const gateway = createGatewayHandler({
    getConfig: async (): Promise<CodepilotConfig | undefined> => {
      try {
        return await loadConfig(opts.defaultCwd ?? process.cwd());
      } catch {
        return undefined;
      }
    },
  });

  const http = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      url.pathname === "/remote/pair"
    ) {
      void serveRemotePair(req, res, url, () => boundPort(http));
      return;
    }
    // Published artifacts serve verbatim over plain GET, ahead of the SPA:
    // `/artifacts/<id>/` resolves the entry file, deeper paths map into the
    // bundle. The store normalizes and containment-checks every subpath.
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname.startsWith("/artifacts/")) {
      void serveArtifact(req, res, url);
      return;
    }
    // Before the static branch and the 426 fallback: a POST to the gateway path
    // must never be answered with "requires a WebSocket upgrade". When the
    // handler declines the path, fall through to the normal serving rules —
    // which is why this branch cannot end the response on its own.
    const fallThrough = (): void => {
      if (staticRoot && (req.method === "GET" || req.method === "HEAD")) {
        void serveStatic(staticRoot, req, res);
        return;
      }
      // This server speaks WebSocket only; a plain GET is a misconfigured
      // client (or someone poking the port) and gets told so.
      res.writeHead(426, { "content-type": "text/plain; charset=utf-8" });
      res.end("This endpoint requires a WebSocket upgrade (CodePilot protocol).\n");
    };
    void gateway(req, res).then((handled) => {
      if (!handled) fallThrough();
    }).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("gateway error\n");
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  const wss = new WebSocketServer({ noServer: true });

  const connections = new Set<{ socket: WebSocket; handle: ServerHandle; alive: boolean }>();

  http.on("upgrade", (req, socket, head) => {
    const port = boundPort(http);
    void authorizeUpgrade(req, {
      token,
      allowedOrigins: opts.allowedOrigins,
      port,
      atCapacity: connections.size >= maxConnections,
    }).then((verdict) => {
      if (!verdict.ok) {
        rejectUpgrade(socket, verdict.status, verdict.reason);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        acceptConnection(ws, req, verdict.remoteGrant);
      });
    });
  });

  function acceptConnection(
    ws: WebSocket,
    req: IncomingMessage,
    remoteGrant?: RemoteGrant,
  ): void {
    const transport = new WebSocketTransport(ws);
    const peer = new Peer({ transport, debug: false });
    const handle = registerServer(peer, { ...opts, remoteGrant });
    void peer.loopDone.catch(() => {});
    const entry = { socket: ws, handle, alive: true };
    connections.add(entry);
    opts.onConnection?.({ count: connections.size, remote: req.socket.remoteAddress ?? undefined });

    ws.on("pong", () => {
      entry.alive = true;
    });
    const cleanup = (): void => {
      if (!connections.delete(entry)) return;
 // Detach this connection's UI subscriptions. Busy sessions keep running
 // in the process-wide live registry so a refresh can resume them; idle
 // sessions are disposed inside handle.dispose → releaseSession.
      void handle.dispose().catch(() => {});
      void peer.close().catch(() => {});
      opts.onConnection?.({ count: connections.size, remote: req.socket.remoteAddress ?? undefined });
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }

  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          for (const entry of connections) {
            if (!entry.alive) {
 // Missed the previous round trip: terminate (not close) so a
 // half-open socket cannot hold sessions open indefinitely.
              entry.socket.terminate();
              continue;
            }
            entry.alive = false;
            try {
              entry.socket.ping();
            } catch {
              entry.socket.terminate();
            }
          }
        }, heartbeatMs)
      : null;
  heartbeat?.unref();

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(opts.port ?? 0, host, () => {
      http.removeListener("error", reject);
      resolve();
    });
  });

  const port = boundPort(http);
  const advertiseHost = opts.advertiseHost ?? host;
  const url = `ws://${advertiseHost}:${port}/rpc${token ? `?token=${token}` : ""}`;

  return {
    port,
    host: advertiseHost,
    token,
    url,
    connectionCount: () => connections.size,
    close: async () => {
      if (heartbeat) clearInterval(heartbeat);
      // Engine teardown: stop every background bash job (dev servers, etc.).
      // Session dispose / cancel deliberately leave jobs alone for reconnect.
      await killAllJobs().catch(() => {});
      const entries = [...connections];
      connections.clear();
      for (const e of entries) {
        await e.handle.dispose().catch(() => {});
        await e.handle.close().catch(() => {});
        e.socket.terminate();
      }
      wss.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function boundPort(server: Server): number {
  const addr = server.address();
  return typeof addr === "object" && addr !== null ? addr.port : 0;
}

interface UpgradeCheck {
  token?: string;
  allowedOrigins?: string[];
  port: number;
  atCapacity: boolean;
}

export type UpgradeVerdict =
  | { ok: true }
  | { ok: false; status: number; reason: string };

/**
 * Decide whether an upgrade request may become a client. Exported for tests —
 * each rejection here is a security boundary, not a nicety.
 */
export function checkUpgrade(
  req: IncomingMessage,
  check: UpgradeCheck,
): UpgradeVerdict {
  if (check.atCapacity) {
    return { ok: false, status: 503, reason: "too many connections" };
  }
  const hostHdr =
    typeof req.headers.host === "string" ? req.headers.host : undefined;
  if (
    !originAllowed(req.headers.origin, check.allowedOrigins, check.port, hostHdr)
  ) {
    return {
      ok: false,
      status: 403,
      reason: `origin not allowed: ${String(req.headers.origin)}`,
    };
  }
  if (check.token !== undefined && !tokenMatches(req, check.token)) {
    return { ok: false, status: 401, reason: "missing or invalid token" };
  }
  return { ok: true };
}

export type AuthorizeUpgradeVerdict =
  | { ok: true; remoteGrant?: RemoteGrant }
  | { ok: false; status: number; reason: string };

/**
 * Like {@link checkUpgrade}, but also accepts a scoped one-time remote-control
 * grant token (from QR redeem) when the master serve token does not match.
 */
export async function authorizeUpgrade(
  req: IncomingMessage,
  check: UpgradeCheck,
): Promise<AuthorizeUpgradeVerdict> {
  const sync = checkUpgrade(req, check);
  if (sync.ok) return { ok: true };
  if (sync.status !== 401 || check.token === undefined) return sync;
  const presented = presentedToken(req);
  if (!presented) return sync;
  const grant = await resolveRemoteGrant(presented);
  if (!grant) return sync;
  return { ok: true, remoteGrant: grant };
}

/**
 * One-time QR landing page: redeem `code`+`s`, then redirect into the SPA with
 * a scoped grant token (not the master serve token).
 */
async function serveRemotePair(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  portOf: () => number,
): Promise<void> {
  const code = url.searchParams.get("code") ?? "";
  const secret = url.searchParams.get("s") ?? "";
  if (!code || !secret) {
    res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><meta charset=utf-8><title>Pairing failed</title>" +
        "<body style='font-family:system-ui;padding:2rem'><h1>Invalid pairing link</h1>" +
        "<p>Missing code or secret. Generate a new one-time QR from CodePilot.</p></body>\n",
    );
    return;
  }
  try {
    const redeemed = await redeemRemotePairing(code, secret);
    const port = portOf();
    const hostHdr = typeof req.headers.host === "string" ? req.headers.host : `${DEFAULT_HOST}:${port}`;
    const q = new URLSearchParams({
      layout: "agent",
      token: redeemed.grant.token,
      remote: "1",
    });
    if (redeemed.cwd) q.set("cwd", redeemed.cwd);
    // Seed the phone's workspace list with the authorized set so it shows every
    // workspace the host picked, not just the active one. JSON keeps paths with
    // commas/spaces intact; the SPA parses this and ignores it if malformed.
    const extra = redeemed.cwds.filter((c) => c && c !== redeemed.cwd);
    if (extra.length) q.set("cwds", JSON.stringify(redeemed.cwds));
    const location = `http://${hostHdr}/?${q.toString()}`;
    if (req.method === "HEAD") {
      res.writeHead(302, { location });
      res.end();
      return;
    }
    res.writeHead(302, {
      location,
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(
      `<!doctype html><meta charset=utf-8><title>Connecting…</title>` +
        `<meta http-equiv="refresh" content="0;url=${escapeHtmlAttr(location)}">` +
        `<body style="font-family:system-ui;padding:2rem"><p>Pairing OK — opening CodePilot…</p>` +
        `<p><a href="${escapeHtmlAttr(location)}">Continue</a></p>` +
        `<p style="color:#666;font-size:13px">This link was single-use and is now consumed.</p></body>\n`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.writeHead(410, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(
      `<!doctype html><meta charset=utf-8><title>Pairing failed</title>` +
        `<body style="font-family:system-ui;padding:2rem"><h1>Pairing failed</h1>` +
        `<p>${escapeHtml(msg)}</p>` +
        `<p>Codes are one-time and expire quickly. Generate a new QR on the desktop.</p></body>\n`,
    );
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

/**
 * A browser always sends `Origin`; other clients (TUI, curl, tests) do not.
 * Only police the value when present — blocking an absent Origin would break
 * every non-browser client for no gain.
 */
export function originAllowed(
  origin: string | undefined,
  allowed: string[] | undefined,
  port: number,
  /** `Host` header from the upgrade — allows phone clients on LAN IP. */
  requestHost?: string,
): boolean {
  // Absent / opaque origins come from non-browser clients and sandboxed
  // (file://) pages. The Electron desktop app loads its SPA over file://,
  // whose WebSocket Origin is the literal "file://". These are still gated by
  // the loopback bind + token, so allow them.
  if (origin === undefined || origin === "" || origin === "null") return true;
  if (origin === "file://" || origin.startsWith("file://")) return true;
  if (allowed?.includes("*")) return true;
  const defaults = [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    `http://[::1]:${port}`,
  ];
  if (defaults.includes(origin) || (allowed?.includes(origin) ?? false)) return true;
  // Same host the browser used to load the page (e.g. http://192.168.x.x:18765).
  if (requestHost) {
    if (origin === `http://${requestHost}` || origin === `https://${requestHost}`) {
      return true;
    }
  }
  return false;
}

function tokenMatches(req: IncomingMessage, expected: string): boolean {
  const presented = presentedToken(req);
  if (presented === undefined) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
 // timingSafeEqual requires equal lengths. Checking length first leaks only
 // the token's length, which is fixed and public anyway.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function presentedToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice("Bearer ".length).trim();
  }
 // Browsers cannot set headers on a WebSocket handshake, so the query
 // parameter is the only option for the web UI.
  const url = new URL(req.url ?? "/", "http://localhost");
  return url.searchParams.get("token") ?? undefined;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  const text = `${status} ${reason}`;
  socket.write(
    `HTTP/1.1 ${text}\r\n` +
      `content-type: text/plain; charset=utf-8\r\n` +
      `content-length: ${Buffer.byteLength(reason + "\n")}\r\n` +
      `connection: close\r\n\r\n${reason}\n`,
  );
  socket.destroy();
}

// ---------------------------------------------------------------------------
// Static SPA hosting (codepilot serve --web, )
// ---------------------------------------------------------------------------

const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

/**
 * Serve a static file from `root` with an SPA fallback (extensionless paths →
 * `index.html`). Traversal outside `root` → 403; missing files with an
 * extension → 404. Resolved via `normalize` + root prefix check.
 */
/**
 * Add `ws://<host> wss://<host>` to the entry HTML's CSP `connect-src` so a
 * non-loopback-served page can open its WebSocket back. No-op without Host or
 * connect-src.
 */
export function withHostConnectSrc(html: string, host: string | undefined): string {
  if (!host) return html;
  // Guard against header injection / odd values: host[:port] only.
  if (!/^[a-zA-Z0-9.\-[\]:]+$/.test(host)) return html;
  const extra = `ws://${host} wss://${host}`;
  if (html.includes(extra)) return html;
  // Append to the end of the connect-src directive, i.e. just before the next
  // "; " directive separator or the closing quote of the content attribute.
  return html.replace(/(connect-src[^;"]*?)(\s*)(;|")/i, (_m, dir, _ws, tail) => `${dir} ${extra}${tail}`);
}

/** Serve one published artifact file. `/artifacts/<id>` redirects to the
 * trailing-slash form so relative asset links inside the page resolve into
 * the bundle; `/artifacts/<id>/` serves the entry file; deeper paths serve
 * verbatim. Artifacts are user-published pages on a loopback daemon — the
 * serving is unauthenticated for the same reason the SPA statics are, and
 * nosniff keeps the declared content type authoritative. */
async function serveArtifact(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const rest = url.pathname.slice("/artifacts/".length);
  const slash = rest.indexOf("/");
  const id = slash === -1 ? rest : rest.slice(0, slash);
  const subpath = slash === -1 ? "" : rest.slice(slash + 1);
  if (!id) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
    return;
  }
  if (slash === -1) {
    res.writeHead(301, { location: `/artifacts/${id}/` });
    res.end();
    return;
  }
  const store = new PublishStore();
  const found = await store.fileFor(id, subpath || undefined);
  if (!found) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
    return;
  }
  try {
    const body = await readFile(found.path);
    res.writeHead(200, {
      "content-type": found.mime,
      "content-length": body.length,
      "x-content-type-options": "nosniff",
      // Published content iterates at a stable URL; every load must revalidate.
      "cache-control": "no-cache",
      // Artifacts are agent-written bundles whose content can be steered by
      // what the agent read. Serving them as live documents of the daemon
      // origin would let injected markup act with that origin's reach, so the
      // browser runs them in a sandboxed opaque origin instead: scripts still
      // execute (interactive artifacts keep working) but the document shares
      // nothing with the control plane — no storage, no ambient authority.
      "content-security-policy": "sandbox allow-scripts allow-modals allow-downloads",
    });
    if (req.method === "HEAD") res.end();
    else res.end(body);
  } catch {
    if (!res.headersSent) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found\n");
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

async function serveStatic(
  root: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  let pathname = decodeURIComponent(url.pathname);
  if (pathname.endsWith("/")) pathname += "index.html";
  const candidate = normalize(join(root, pathname));
 // Containment check: the normalized path must stay inside the root.
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("forbidden\n");
    return;
  }
  const send = async (filePath: string): Promise<boolean> => {
    try {
      let body = await readFile(filePath);
      const type = STATIC_CONTENT_TYPES[extname(filePath).toLowerCase()] ??
        "application/octet-stream";
      // The SPA's CSP only allows a ws connection back to loopback. When the
      // page is loaded over a LAN IP (phone remote control), the SPA dials
      // `ws://<that-host>/rpc`, which loopback-only CSP would block. Rewrite the
      // entry HTML's connect-src to also allow ws/wss to the exact host the
      // request came in on — no wider than the origin already serving the page.
      if (filePath.endsWith(".html")) {
        body = Buffer.from(withHostConnectSrc(body.toString("utf8"), req.headers.host), "utf8");
      }
      res.writeHead(200, {
        "content-type": type,
        "content-length": body.length,
 // Fingerprinted assets (Vite hashes) may be cached forever; the
 // entry HTML must always revalidate so new deploys show up.
        "cache-control": filePath.endsWith(".html")
          ? "no-cache"
          : "public, max-age=31536000, immutable",
      });
      if (req.method === "HEAD") res.end();
      else res.end(body);
      return true;
    } catch {
      return false;
    }
  };
  if (await send(candidate)) return;
 // SPA fallback: extensionless paths are client-side routes.
  if (!extname(pathname)) {
    if (await send(join(root, "index.html"))) return;
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("not found\n");
}
