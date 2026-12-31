/**
 * WebSocket server lifecycle: startWebSocketServer with heartbeat, connection caps
 * and upgrade plumbing. Split from ws.ts.
 */

import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createTunnelProxy } from "./tunnelProxy.js";
import { resolve } from "node:path";
import { type CodepilotConfig, killAllJobs, loadConfig, reapOrphanedBashProcesses, type RemoteGrant } from "@codepilot/core";
import { type WebSocket, WebSocketServer } from "ws";
import { createGatewayHandler } from "./gateway/server.js";
import { Peer } from "./rpc.js";
import { registerServer, type ServerHandle, type ServerOptions } from "./server.js";
import { serveArtifact, serveRemotePair, serveStatic } from "./wsStatic.js";
import { WebSocketTransport } from "./wsTransport.js";
import { authorizeUpgrade, rejectUpgrade } from "./wsUpgrade.js";

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface WebSocketServerOptions extends ServerOptions {
  /** Port to listen on. 0 picks a free one (read it back from the handle). */
  port?: number | undefined;
  /**
   * Unix domain socket path to listen on INSTEAD of TCP. Local-only posture:
   * filesystem permissions replace network reachability as the access-control
   * perimeter, and no port is ever allocated. The token check still applies —
   * the socket file is not the authorization boundary. Browsers cannot dial
   * unix sockets, so this mode is for CLI/TUI/IDE attach, not web remote.
   */
  socketPath?: string | undefined;
  /** Interface to bind. Default `127.0.0.1` — see the security notes above. */
  host?: string | undefined;
  /**
   * Host to ADVERTISE in the handle's `host`/`url` when it must differ from the
   * bind `host` (e.g. bind `0.0.0.0` for LAN but advertise `127.0.0.1` so
   * loopback-only discovery keeps working). Defaults to `host`.
   */
  advertiseHost?: string | undefined;
  /**
   * Shared secret every upgrade must present, as `?token=<t>` or
   * `Authorization: Bearer <t>`. Generated randomly when omitted. Set
   * `auth: "none"` to disable the check entirely (tests / trusted networks).
   */
  token?: string | undefined;
  auth?: "token" | "none" | undefined;
  /**
   * Extra browser origins allowed (localhost + 127.0.0.1 are always allowed).
   * `"*"` accepts any origin — that removes the only defence against a
   * malicious page, so pair it with `auth: "token"` and a guarded token.
   */
  allowedOrigins?: string[] | undefined;
  /** Ping interval in ms for dropping dead sockets. Default 30_000; 0 disables. */
  heartbeatMs?: number | undefined;
  /**
   * Refuse connections beyond this many concurrent clients. Each client can
   * start its own agent loops, so this is a resource bound, not politeness.
   * Default 16.
   */
  maxConnections?: number | undefined;
  /** Called whenever a client connects or disconnects (for CLI logging). */
  onConnection?: ((info: { count: number; remote?: string | undefined }) => void) | undefined;
  /**
   * Optional static asset dir for the web SPA. Served with SPA fallback
   * (extensionless → `index.html`); traversal outside root rejected. Static
   * GETs aren't token-gated (the token gates the WS handshake).
   */
  staticRoot?: string | undefined;
  /** Embed the browser tunnel forward proxy on this listener. The proxy shares
   * the server token as its credential — it forwards to arbitrary destinations
   * by design (that is the feature), so it only exists when the browser
   * feature is configured to share the daemon network position. */
  /** Gate the shared-listener browser tunnel proxy. */
  browserTunnel?: boolean | undefined;
  /** Resolve browserTunnel lazily on the first proxy request so daemon startup
   * does not have to read the full config before the listener is ready. */
  resolveBrowserTunnel?: (() => boolean | Promise<boolean>) | undefined;
}

export interface WebSocketServerHandle {
  /** The bound port (useful when `port: 0` was requested). */
  readonly port: number;
  readonly host: string;
  /** The token clients must present, or undefined when auth is disabled. */
  readonly token?: string | undefined;
  /** `ws://host:port` plus the token query when auth is enabled. */
  readonly url: string;
  /** Number of live client connections. */
  connectionCount(): number;
  /** Unix socket path when bound to one — absent in TCP mode. */
  socketPath?: string | undefined;
  /** Stop listening and tear down every connection's sessions. */
  close(): Promise<void>;
}

export const DEFAULT_HOST = "127.0.0.1";

const DEFAULT_HEARTBEAT_MS = 30_000;

const DEFAULT_MAX_CONNECTIONS = 16;

const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

/** Forward-proxy wiring for the shared listener: eager when configured at
 * startup, lazily resolved on the first proxy request when the gate is async. */
function createTunnelForwarder(opts: WebSocketServerOptions, token: string | undefined) {
  const eager = opts.browserTunnel === true && token ? createTunnelProxy({ token }) : undefined;
  const lazyGate = opts.browserTunnel === undefined && typeof opts.resolveBrowserTunnel === "function";
  let lazyProxy: ReturnType<typeof createTunnelProxy> | null = null;
  let lazyPromise: Promise<ReturnType<typeof createTunnelProxy> | null> | null = null;
  const resolveLazy = (): Promise<ReturnType<typeof createTunnelProxy> | null> => {
    if (lazyPromise) return lazyPromise;
    lazyPromise = (async () => {
      try {
        const enabled = (await opts.resolveBrowserTunnel?.()) === true;
        if (enabled && token) lazyProxy = createTunnelProxy({ token });
      } catch {
        lazyProxy = null;
      }
      return lazyProxy;
    })();
    return lazyPromise;
  };
  const handleHttp = (req: IncomingMessage, res: ServerResponse, next: (req: IncomingMessage, res: ServerResponse) => void): void => {
    // Absolute-URI requests are forward-proxy traffic from a tunneled browser,
    // never the daemon's own API — the proxy decides them before anything else.
    const rawUrl = req.url ?? "";
    if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
      if (eager) {
        if (eager.handleProxyRequest(req, res)) return;
      } else if (lazyGate) {
        void resolveLazy().then((proxy) => {
          if (proxy?.handleProxyRequest(req, res)) return;
          next(req, res);
        });
        return;
      }
    }
    next(req, res);
  };
  const installConnect = (http: Server): void => {
    if (eager) {
      http.on("connect", (req, socket, head) => {
        eager.handleConnect(req, socket as never, head);
      });
    } else if (lazyGate) {
      http.on("connect", (req, socket, head) => {
        void resolveLazy().then((proxy) => {
          if (proxy) proxy.handleConnect(req, socket as never, head);
          else socket.destroy();
        });
      });
    }
  };
  return { handleHttp, installConnect };
}

/**
 * Start an HTTP server that accepts WebSocket upgrades and (when `staticRoot`
 * is set) serves the web SPA over plain GET. What gates a connection is the
 * origin + token check in {@link checkUpgrade}.
 */
export async function startWebSocketServer(opts: WebSocketServerOptions = {}): Promise<WebSocketServerHandle> {
  // A replaced or force-killed engine cannot run its exit hook. Stop bash
  // trees whose owner is gone before this listener accepts clients.
  await reapOrphanedBashProcesses().catch(() => {});
  const host = opts.host ?? DEFAULT_HOST;
  const authMode = opts.auth ?? "token";
  const token = authMode === "none" ? undefined : (opts.token ?? randomBytes(24).toString("hex"));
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

  const tunnelForwarder = createTunnelForwarder(opts, token);

  const handleHttpRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/remote/pair") {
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
    void gateway(req, res)
      .then((handled) => {
        if (!handled) fallThrough();
      })
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
          res.end("gateway error\n");
        } else if (!res.writableEnded) {
          res.end();
        }
      });
  };

  const http = createServer((req, res) => tunnelForwarder.handleHttp(req, res, handleHttpRequest));
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  const connections = new Set<{
    socket: WebSocket;
    handle: ServerHandle;
    alive: boolean;
    missed: number;
  }>();
  /** Missed pong rounds tolerated before dropping a connection. Heavy history
   * replay can block a tab's event loop for one round; a second round gives
   * the socket a chance to answer instead of flashing reconnect UI. */
  const MAX_MISSED_PONGS = 2;

  tunnelForwarder.installConnect(http);

  http.on("upgrade", (req, socket, head) => {
    const port = boundPort(http);
    void authorizeUpgrade(req, {
      token,
      allowedOrigins: opts.allowedOrigins,
      port,
      atCapacity: connections.size >= maxConnections,
      requireOrigin: token === undefined,
    }).then((verdict) => {
      if (!verdict.ok) {
        rejectUpgrade(socket, verdict.status, verdict.reason);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        acceptConnection(ws, req, opts, connections, verdict.remoteGrant);
      });
    });
  });

  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          for (const entry of connections) {
            if (!entry.alive) {
              entry.missed += 1;
              if (entry.missed >= MAX_MISSED_PONGS) {
                // Missed every tolerated round trip: terminate (not close) so
                // a half-open socket cannot hold sessions open indefinitely.
                entry.socket.terminate();
                continue;
              }
            } else {
              entry.missed = 0;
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
    if (opts.socketPath) {
      http.listen(opts.socketPath, () => {
        http.removeListener("error", reject);
        resolve();
      });
    } else {
      http.listen(opts.port ?? 0, host, () => {
        http.removeListener("error", reject);
        resolve();
      });
    }
  });

  const port = opts.socketPath ? 0 : boundPort(http);
  const advertiseHost = opts.advertiseHost ?? host;
  // ws+unix addressing (the `ws` package's convention): the socket path up to
  // the colon, then the request path — clients dial this URL unchanged.
  const url = opts.socketPath
    ? `ws+unix://${opts.socketPath}:/rpc${token ? `?token=${token}` : ""}`
    : `ws://${advertiseHost}:${port}/rpc${token ? `?token=${token}` : ""}`;

  return {
    port,
    host: advertiseHost,
    token,
    url,
    ...(opts.socketPath ? { socketPath: opts.socketPath } : {}),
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
      // Node does not remove the socket file on close — a clean shutdown
      // must not leave a stale bind behind for the next daemon to trip over.
      if (opts.socketPath) {
        try {
          unlinkSync(opts.socketPath);
        } catch {
          /* already gone */
        }
      }
    },
  };
}

function acceptConnection(
  ws: WebSocket,
  req: IncomingMessage,
  opts: WebSocketServerOptions,
  connections: Set<{ socket: WebSocket; handle: ServerHandle; alive: boolean; missed: number }>,
  remoteGrant?: RemoteGrant,
): void {
  const transport = new WebSocketTransport(ws);
  const peer = new Peer({ transport, debug: false });
  const handle = registerServer(peer, { ...opts, remoteGrant });
  void peer.loopDone.catch(() => {});
  const entry = { socket: ws, handle, alive: true, missed: 0 };
  connections.add(entry);
  opts.onConnection?.({
    count: connections.size,
    remote: req.socket.remoteAddress ?? undefined,
  });

  ws.on("pong", () => {
    entry.alive = true;
    entry.missed = 0;
  });
  const cleanup = (): void => {
    if (!connections.delete(entry)) return;
    // Detach this connection's UI subscriptions. Busy sessions keep running
    // in the process-wide live registry so a refresh can resume them; idle
    // sessions are disposed inside handle.dispose → releaseSession.
    void handle.dispose().catch(() => {});
    void peer.close().catch(() => {});
    opts.onConnection?.({
      count: connections.size,
      remote: req.socket.remoteAddress ?? undefined,
    });
  };
  ws.on("close", cleanup);
  ws.on("error", cleanup);
}

function boundPort(server: Server): number {
  const addr = server.address();
  return typeof addr === "object" && addr !== null ? addr.port : 0;
}
