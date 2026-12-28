// Credential-injecting TLS termination for one CONNECT tunnel. Only hosts
// with a configured injection rule take this path — everything else in the
// proxy keeps blind-tunneling. The client speaks TLS to the proxy with a
// per-host leaf minted by the local CA; the proxy speaks real verified TLS to
// the upstream. On the decrypted HTTP/1.1 stream the configured headers are
// REPLACED (never merely appended) with secrets read from the host process
// environment at request time — sandboxed commands can use the credential's
// authority but cannot read its value out of the environment, because it is
// never there.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { connect as tlsConnect, TLSSocket } from "node:tls";
import { exec, execFile } from "node:child_process";

import type { MitmCa } from "./mitmCa.js";

export interface CredentialInjection {
  /** Host glob this rule applies to (same single-label `*` syntax as allow). */
  host: string;
  /** Env var in the HOST (daemon) process holding the secret. */
  env?: string | undefined;
  /** Shell command run in the host process whose trimmed stdout is the secret
   * (keychain helpers, `gh auth token`, password-store CLIs). */
  command?: string | undefined;
  /** Header to own on matching requests. Default "authorization". */
  header?: string | undefined;
  /** Value prefix, e.g. "Bearer ". Default none. */
  prefix?: string | undefined;
}

function injectionMatcher(rules: CredentialInjection[]): (host: string) => CredentialInjection[] {
  const compiled = rules.map((rule) => {
    const esc = rule.host
      .trim()
      .toLowerCase()
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, "[^.]*");
    return { rule, re: new RegExp(`^${esc}$`) };
  });
  return (host: string) => {
    const h = host.toLowerCase().replace(/\.$/, "");
    return compiled.filter((c) => c.re.test(h)).map((c) => c.rule);
  };
}

const COMMAND_TIMEOUT_MS = 5_000;
const COMMAND_CACHE_TTL_MS = 60_000;
const COMMAND_FAILURE_TTL_MS = 10_000;

type SecretResolver = (rule: CredentialInjection) => Promise<string | undefined>;

export interface SecretResolverStats {
  /** Resolution executions (cache misses). */
  attempts: number;
  /** Executions that produced no secret. */
  failures: number;
}

/** Resolve rule secrets, caching per source key so a busy tunnel neither
 * spawns the helper nor re-reads the environment per request. Both hits and
 * failures are cached — a broken helper must not be retried at request rate.
 * `onFailure` fires once per failed EXECUTION (not per request): the failure
 * cache TTL is the natural rate limit, so a broken rule yields at most one
 * report per COMMAND_FAILURE_TTL_MS instead of a flood. */
export function createSecretResolver(
  onFailure?: (rule: CredentialInjection, stats: SecretResolverStats) => void,
): SecretResolver & { stats: () => SecretResolverStats } {
  const cache = new Map<string, { value: string | undefined; expires: number }>();
  const stats: SecretResolverStats = { attempts: 0, failures: 0 };
  const resolve = async (rule: CredentialInjection): Promise<string | undefined> => {
    const key = rule.env ? `env:${rule.env}` : rule.command ? `cmd:${rule.command}` : undefined;
    if (!key) return undefined;
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expires > now) return hit.value;
    stats.attempts++;
    let value: string | undefined;
    if (rule.env) {
      const v = process.env[rule.env];
      value = v !== undefined && v.trim() !== "" ? v : undefined;
    } else {
      value = await new Promise<string | undefined>((done) => {
        const onDone = (err: Error | null, stdout: string) => {
          if (err) {
            done(undefined);
            return;
          }
          const trimmed = stdout.trim();
          done(trimmed.length > 0 ? trimmed : undefined);
        };
        const opts = { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024 };
        if (process.platform === "win32") {
          // Go through Node's shell mode so cmd.exe receives the command line
          // intact (an argv-array /c addition gets its quotes backslash-escaped).
          exec(rule.command!, opts, onDone);
        } else {
          execFile("/bin/sh", ["-c", rule.command!], opts, onDone);
        }
      });
    }
    if (value === undefined) {
      stats.failures++;
      onFailure?.(rule, { ...stats });
    }
    cache.set(key, {
      value,
      expires: now + (value === undefined ? COMMAND_FAILURE_TTL_MS : COMMAND_CACHE_TTL_MS),
    });
    return value;
  };
  resolve.stats = () => ({ ...stats });
  return resolve;
}

export function matchingInjections(rules: CredentialInjection[], host: string): CredentialInjection[] {
  return injectionMatcher(rules)(host);
}

interface MitmSession {
  /** Destroy downstream/upstream state associated with the tunnel. */
  destroy(): void;
}

/**
 * Terminate TLS on `clientSocket` as `host` and relay the decrypted HTTP/1.1
 * traffic to the real `host:port` over verified TLS, applying the matching
 * injection rules to every request. Errors anywhere tear the tunnel down —
 * a half-broken MITM session must never silently degrade to plaintext.
 */
export async function startMitmTunnel(input: {
  clientSocket: Socket;
  head: Buffer;
  host: string;
  port: number;
  ca: MitmCa;
  rules: CredentialInjection[];
  upstreamCa?: string | undefined;
  resolver: SecretResolver;
}): Promise<MitmSession> {
  const { clientSocket, head, host, port, ca, rules, upstreamCa, resolver } = input;
  const leaf = await ca.leafFor(host);

  const tlsSock = new TLSSocket(clientSocket, {
    isServer: true,
    key: leaf.keyPem,
    cert: leaf.certPem,
    // No ALPN advertisement: clients offering h2 fall back to HTTP/1.1,
    // which is what the relay speaks. TLS1.3-only clients still work.
  });
  if (head && head.length > 0) tlsSock.unshift(head);

  // Parse the decrypted stream with the stock HTTP server machinery: correct
  // keep-alive, chunked framing and body semantics without a hand-rolled
  // parser. The server is never listened on; connections are fed in directly.
  const inner: Server = createServer();
  inner.on("request", (req: IncomingMessage, res: ServerResponse) => {
    void relayRequest(req, res, host, port, rules, upstreamCa, resolver);
  });
  inner.on("upgrade", (req: IncomingMessage, sock: Socket, upgradeHead: Buffer) => {
    void relayUpgrade(req, sock, upgradeHead, host, port, rules, upstreamCa, resolver);
  });
  inner.on("clientError", () => tlsSock.destroy());

  tlsSock.on("secure", () => {
    inner.emit("connection", tlsSock);
  });
  tlsSock.on("error", () => clientSocket.destroy());
  clientSocket.on("error", () => tlsSock.destroy());
  clientSocket.on("close", () => tlsSock.destroy());

  return {
    destroy() {
      tlsSock.destroy();
      inner.close();
    },
  };
}

/** Replace rule-owned headers with the host-side secrets. A configured rule
 * owns its header outright: client-supplied values are dropped even when the
 * secret is missing, so a sandboxed process cannot smuggle a bearer for a
 * host the user designated as brokered. Must run AFTER stripHopByHop: the
 * client's connection directive names headers to strip, and stripping after
 * injection would strip the credential itself. */
async function applyInjections(headers: Record<string, string | string[]>, rules: CredentialInjection[], resolver: SecretResolver): Promise<void> {
  for (const rule of rules) {
    const header = (rule.header ?? "authorization").toLowerCase();
    delete headers[header];
    const secret = await resolver(rule).catch(() => undefined);
    if (secret) headers[header] = `${rule.prefix ?? ""}${secret}`;
  }
}

/** RFC 7230 §6.1: hop-by-hop headers describe one connection, not the
 * message — a proxy must not forward them. The Connection header additionally
 * names further headers to strip, and that list is attacker-controlled here:
 * a sandboxed client sending "Connection: authorization" would otherwise
 * instruct conformant upstreams/CDNs to drop the very credential this proxy
 * injects (and, worse, turns stripping semantics into a manipulation vector).
 * `keep` covers the upgrade handshake, where connection/upgrade ARE the
 * end-to-end mechanism being negotiated. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

export function stripHopByHop(headers: Record<string, string | string[]>, keep: ReadonlySet<string> = new Set()): void {
  const conn = headers.connection;
  if (conn !== undefined) {
    const named = (Array.isArray(conn) ? conn.join(",") : conn).split(",");
    for (const raw of named) {
      const name = raw.trim().toLowerCase();
      if (name && !keep.has(name)) delete headers[name];
    }
  }
  for (const h of HOP_BY_HOP) {
    if (!keep.has(h)) delete headers[h];
  }
}

/** A CONNECT tunnel pins the origin: a client sending an absolute-form
 * request-target for a different host must not confuse the upstream — the
 * connection is fixed, only the path is the client's to choose. */
function originForm(url: string | undefined): string {
  if (!url) return "/";
  if (!/^https?:\/\//i.test(url)) return url;
  try {
    const u = new URL(url);
    return (u.pathname || "/") + u.search;
  } catch {
    return "/";
  }
}

async function relayRequest(
  req: IncomingMessage,
  res: ServerResponse,
  host: string,
  port: number,
  rules: CredentialInjection[],
  upstreamCa: string | undefined,
  resolver: SecretResolver,
): Promise<void> {
  const headers: Record<string, string | string[]> = {
    ...(req.headers as Record<string, string | string[]>),
  };
  stripHopByHop(headers);
  await applyInjections(headers, rules, resolver);
  headers.host = port === 443 ? host : `${host}:${port}`;

  const upstream = httpsRequest(
    {
      host,
      port,
      method: req.method,
      path: originForm(req.url),
      headers,
      // Upstream verification stays stock: the broker only ever weakens the
      // client-facing hop (which the user opted into via the CA), never the
      // real certificate validation toward the destination.
      rejectUnauthorized: true,
      ...(upstreamCa ? { ca: upstreamCa } : {}),
    },
    (up) => {
      const responseHeaders: Record<string, string | string[]> = {
        ...(up.headers as Record<string, string | string[]>),
      };
      stripHopByHop(responseHeaders);
      res.writeHead(up.statusCode ?? 502, responseHeaders);
      up.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
}

async function relayUpgrade(
  req: IncomingMessage,
  clientSide: Socket,
  head: Buffer,
  host: string,
  port: number,
  rules: CredentialInjection[],
  upstreamCa: string | undefined,
  resolver: SecretResolver,
): Promise<void> {
  // Upgrade traffic (websockets and friends) is opaque after the 101: open a
  // raw TLS pipe upstream, replay the handshake request, then splice bytes.
  const injected: Record<string, string | string[]> = {
    ...(req.headers as Record<string, string | string[]>),
  };
  stripHopByHop(injected, new Set(["connection", "upgrade"]));
  await applyInjections(injected, rules, resolver);
  const up = tlsConnect(
    {
      host,
      port,
      servername: host,
      rejectUnauthorized: true,
      ...(upstreamCa ? { ca: upstreamCa } : {}),
    },
    () => {
      const lines = [`${req.method} ${originForm(req.url)} HTTP/1.1`];
      for (const [k, v] of Object.entries(injected)) {
        if (k.toLowerCase() === "host") {
          lines.push(`Host: ${port === 443 ? host : `${host}:${port}`}`);
        } else if (v !== undefined) {
          lines.push(`${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
        }
      }
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head && head.length > 0) up.write(head);
      clientSide.pipe(up).pipe(clientSide);
    },
  );
  up.on("error", () => clientSide.destroy());
  clientSide.on("error", () => up.destroy());
}
