// Browser tunnel proxy: a token-authenticated forward proxy embedded in the
// daemon's HTTP server. When the daemon is remote from the desktop client,
// the visible browser's traffic would otherwise leave from the wrong network —
// `localhost` would mean the operator's machine instead of the daemon host the
// agent actually works on. Pointing the browser at this proxy makes the
// daemon host the egress network for page traffic.
//
// Auth is the daemon's connection token in a Basic proxy credential: the proxy
// is a forward proxy to arbitrary destinations by design (that is the
// feature), so the credential check is the entire boundary. Every destination
// — including daemon-local services — is reachable through it; the feature is
// documented as network-position sharing and is gated by configuration.

import { createHash, timingSafeEqual } from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, type Socket } from "node:net";

export interface TunnelProxyOptions {
  /** The daemon connection token — the credential the proxy demands. */
  token: string;
  /** Audit hook for accepted tunnels; receives the CONNECT/forward target. */
  onTunnel?: ((target: string) => void) | undefined;
}

export interface TunnelProxy {
  /** Handle the HTTP server's 'connect' event. Owns the socket from here. */
  handleConnect(req: IncomingMessage, socket: Socket, head: Buffer): void;
  /** Handle absolute-URI proxy requests inside the normal request handler.
   * Returns false for origin-form requests, which are the daemon's own API. */
  handleProxyRequest(req: IncomingMessage, res: ServerResponse): boolean;
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers["proxy-authorization"];
  if (!header || !header.startsWith("Basic ")) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(header.slice(6), "base64").toString();
  } catch {
    return false;
  }
  const separator = decoded.indexOf(":");
  if (separator < 0) return false;
  const password = decoded.slice(separator + 1);
  const a = createHash("sha256").update(password).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

function challenge407(socket: Socket): void {
  socket.write("HTTP/1.1 407 Proxy Authentication Required\r\n" + 'Proxy-Authenticate: Basic realm="codepilot-daemon"\r\n' + "Content-Length: 0\r\n\r\n");
  socket.destroySoon();
}

function parseConnectTarget(url: string | undefined): { host: string; port: number } | null {
  if (!url) return null;
  const separator = url.lastIndexOf(":");
  if (separator <= 0 || separator === url.length - 1) return null;
  const host = url.slice(0, separator);
  // IPv6 literals arrive bracketed — strip the brackets for net.connect.
  const bareHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const port = Number(url.slice(separator + 1));
  if (!bareHost || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: bareHost, port };
}

export function createTunnelProxy(options: TunnelProxyOptions): TunnelProxy {
  return {
    handleConnect(req, socket, head) {
      socket.on("error", () => socket.destroy());
      if (!authorized(req, options.token)) {
        challenge407(socket);
        return;
      }
      const target = parseConnectTarget(req.url);
      if (!target) {
        socket.write("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
        socket.destroySoon();
        return;
      }
      options.onTunnel?.(`connect:${target.host}:${target.port}`);
      const upstream = netConnect(target.port, target.host);
      upstream.on("error", () => {
        // Once the 200 is sent the failure is just a broken stream; before it,
        // the honest answer is a 502.
        if (!socket.destroyed) {
          try {
            socket.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
          } catch {
            /* socket already gone */
          }
          socket.destroy();
        }
      });
      upstream.on("connect", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
    },

    handleProxyRequest(req, res) {
      const url = req.url ?? "";
      if (!url.startsWith("http://")) return false;
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        res.writeHead(400).end();
        return true;
      }
      if (!authorized(req, options.token)) {
        res
          .writeHead(407, {
            "proxy-authenticate": 'Basic realm="codepilot-daemon"',
          })
          .end();
        return true;
      }
      options.onTunnel?.(`forward:${target.host}${target.pathname}`);
      const headers: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        // Hop-by-hop and proxy-scoped headers never cross into the upstream.
        if (lower === "proxy-authorization" || lower === "proxy-connection" || lower === "connection") continue;
        headers[key] = value;
      }
      headers.host = target.host;
      const upstream = httpRequest(
        {
          host: target.hostname,
          port: target.port === "" ? 80 : Number(target.port),
          path: `${target.pathname}${target.search}`,
          method: req.method,
          headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers as never);
          upRes.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
      return true;
    },
  };
}
