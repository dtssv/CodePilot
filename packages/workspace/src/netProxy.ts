// Cooperative network egress proxy: a dependency-free HTTP/HTTPS forward proxy
// enforcing a host allowlist, pointed at by HTTP_PROXY/HTTPS_PROXY. Cooperative
// only (raw sockets bypass it); HTTPS via CONNECT is tunneled, not terminated;
// hosts matched by allowlist globs, everything else refused with a 403.

import { createServer, request as httpRequest, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import type { lookup as dnsLookupCb } from "node:dns";

import type { MitmCa } from "./mitmCa.js";
import { createSecretResolver, matchingInjections, startMitmTunnel, stripHopByHop, type CredentialInjection, type SecretResolverStats } from "./mitmConnect.js";
import { makeValidatingLookup } from "./netLookup.js";
import { isLiteralIpHost } from "./privateIp.js";

interface NetProxyPolicy {
  /** Host globs allowed to be reached. Case-insensitive. Empty = deny all. */
  allow: string[];
  /** Permit destinations resolving into loopback/private/link-local space.
   * Default false: an allowlisted domain whose DNS points inward is refused,
   * so the proxy cannot be used as a deputy against internal services. Hosts
   * written as IP literals or `localhost` are taken as explicit local intent
   * regardless — no DNS ambiguity exists in those forms. */
  allowLocal?: boolean | undefined;
  /** Allowed destination ports. Default [80, 443]. */
  allowPorts?: number[] | undefined;
  /** Record refused hosts (for surfacing to the model). Default true. */
  denyLog?: boolean | undefined;
}

export interface NetProxyMitm {
  /** Local CA minting per-host leaves. Absent → injection rules are inert. */
  ca: MitmCa;
  /** Credential injection rules; matched hosts get TLS-terminated relaying. */
  rules: CredentialInjection[];
  /** Extra trust roots for upstream verification (e.g. enterprise inspection
   * roots). Default: the system/bundled store. */
  upstreamCa?: string | undefined;
}

/** Compile a host glob ("*.example.com", "example.com") to a matcher. */
function hostMatcher(globs: string[]): (host: string) => boolean {
  const patterns = globs.map((g) => {
    const esc = g
      .trim()
      .toLowerCase()
      .replace(/[.+^${}()|[\]\\]/g, "\\$&") // escape regex specials except *
      .replace(/\*/g, "[^.]*"); // * matches a single label segment
    return new RegExp(`^${esc}$`);
  });
  return (host: string) => {
    const h = host.toLowerCase().replace(/\.$/, "");
    return patterns.some((p) => p.test(h));
  };
}

/** Parse a `host:port` authority; defaults the port when absent. */
export function parseAuthority(authority: string, defaultPort: number): { host: string; port: number } {
  // IPv6 literal in brackets, e.g. [::1]:443
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(authority);
  if (v6) return { host: v6[1]!, port: v6[2] ? Number(v6[2]) : defaultPort };
  const idx = authority.lastIndexOf(":");
  if (idx > 0 && /^\d+$/.test(authority.slice(idx + 1))) {
    return {
      host: authority.slice(0, idx),
      port: Number(authority.slice(idx + 1)),
    };
  }
  return { host: authority, port: defaultPort };
}

/** Control evidence emitted by the proxy. Host/port/header/counters only —
 * never secret values, command strings, or request content. */
export interface NetProxyEvent {
  kind: "refusal" | "tunnel" | "secret_failure";
  host: string;
  port?: number | undefined;
  header?: string | undefined;
  source?: "env" | "command" | undefined;
  attempts?: number | undefined;
  failures?: number | undefined;
}

export interface RunningNetProxy {
  /** Loopback port the proxy listens on. */
  port: number;
  /** Hosts that were refused (deduplicated, in first-seen order). */
  readonly refusals: readonly string[];
  /** Running secret-resolution counters; absent when no injection rules are
   * configured. Failure rate is failures/attempts. */
  secretStats(): SecretResolverStats | undefined;
  /** Replace the live allowlist. The listen port stays put so the jail's
   * proxy rule does not have to be rebuilt mid-session. */
  setAllow(hosts: readonly string[]): void;
  /** Stop the proxy and release the port. */
  close(): Promise<void>;
}

/** Plain HTTP forward-proxy request handler (absolute-form URLs). */
function createProxyHttpHandler(args: {
  permit: (host: string, port: number) => boolean;
  refuse: (host: string, port?: number) => void;
  explicitLocal: (host: string) => boolean;
  lookup: ReturnType<typeof makeValidatingLookup>;
}): (req: IncomingMessage, res: ServerResponse) => void {
  const { permit, refuse, explicitLocal, lookup } = args;
  return (req, res) => {
    let target: URL;
    try {
      target = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end("bad proxy request");
      return;
    }
    const port = target.port ? Number(target.port) : 80;
    if (!permit(target.hostname, port)) {
      refuse(target.hostname, port);
      res.writeHead(403).end(`host not allowed: ${target.hostname}`);
      return;
    }
    const headers: Record<string, string | string[]> = {
      ...(req.headers as Record<string, string | string[]>),
    };
    stripHopByHop(headers);
    const upstream = httpRequest(
      {
        host: target.hostname,
        port,
        lookup: explicitLocal(target.hostname) ? undefined : (lookup as never),
        method: req.method,
        path: target.pathname + target.search,
        headers,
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
  };
}

/** HTTPS (and any TLS) via CONNECT: allow/deny then blind-tunnel bytes, or
 * broker the connection when MITM credential injection matches the host. */
function attachProxyConnectHandler(
  server: Server,
  args: {
    mitm: NetProxyMitm | undefined;
    permit: (host: string, port: number) => boolean;
    refuse: (host: string, port?: number) => void;
    emit: (e: NetProxyEvent) => void;
    explicitLocal: (host: string) => boolean;
    lookup: ReturnType<typeof makeValidatingLookup>;
    resolver: ReturnType<typeof createSecretResolver>;
    tunnels: Set<Socket>;
  },
): void {
  const { mitm, permit, refuse, emit, explicitLocal, lookup, resolver, tunnels } = args;
  server.on("connect", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    tunnels.add(clientSocket);
    clientSocket.on("close", () => tunnels.delete(clientSocket));
    const { host, port } = parseAuthority(req.url ?? "", 443);
    if (!permit(host, port)) {
      refuse(host, port);
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const rules = mitm ? matchingInjections(mitm.rules, host) : [];
    if (mitm && rules.length > 0) {
      // Brokered host: terminate TLS and relay decrypted traffic with the
      // configured headers injected. Failure to establish the tunnel closes
      // the connection outright — never fall back to blind-tunneling, or the
      // client would face certificate errors it cannot diagnose.
      emit({ kind: "tunnel", host, port });
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      void startMitmTunnel({
        clientSocket,
        head,
        host,
        port,
        ca: mitm.ca,
        rules,
        upstreamCa: mitm.upstreamCa,
        resolver,
      }).catch(() => clientSocket.destroy());
      return;
    }
    const upstream = netConnect(
      {
        port,
        host,
        lookup: explicitLocal(host) ? undefined : (lookup as never),
      },
      () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      },
    );
    const kill = () => {
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on("error", kill);
    clientSocket.on("error", kill);
  });
}

/**
 * Start the allowlist proxy on 127.0.0.1 with an ephemeral port. Returns once
 * it is listening. Fails the returned promise if it cannot bind.
 */
export function startNetProxy(
  policy: NetProxyPolicy,
  mitm?: NetProxyMitm,
  opts?: {
    /** Test seam: replace the system resolver beneath validation. */
    baseLookup?: typeof dnsLookupCb | undefined;
    /** Audit seam: control evidence (refusals, brokered tunnels, secret
     * failures). Invoked synchronously; must not throw into the proxy. */
    onEvent?: ((e: NetProxyEvent) => void) | undefined;
    /** Restrict the listen port to this inclusive span instead of the
     * ephemeral pool. The WFP loopback complement for the Windows sandbox
     * account permanently exempts exactly one span — a proxy bound outside it
     * is unreachable from inside the jail, which turns proxy mode into silent
     * total egress loss rather than an allowlist. When the span is exhausted
     * the start fails rather than binding outside it, because reachable but
     * unenforceable is worse than absent. */
    portRange?: { low: number; high: number } | undefined;
  },
): Promise<RunningNetProxy> {
  const emit = (e: NetProxyEvent): void => {
    try {
      opts?.onEvent?.(e);
    } catch {
      /* audit must never break networking */
    }
  };
  // One resolver per proxy: command-source secrets share their cache across
  // every tunnel and request of the session.
  const resolver = createSecretResolver((rule, stats) => {
    emit({
      kind: "secret_failure",
      host: rule.host,
      header: (rule.header ?? "authorization").toLowerCase(),
      source: rule.env ? "env" : "command",
      attempts: stats.attempts,
      failures: stats.failures,
    });
  });
  let allowed = hostMatcher(policy.allow ?? []);
  const ports = new Set(policy.allowPorts && policy.allowPorts.length > 0 ? policy.allowPorts : [80, 443]);
  const denyLog = policy.denyLog ?? true;
  const refusals: string[] = [];
  const seen = new Set<string>();
  const refuse = (host: string, port?: number) => {
    if (!denyLog) return;
    if (seen.has(host)) return;
    seen.add(host);
    refusals.push(host);
    emit({ kind: "refusal", host, ...(port !== undefined ? { port } : {}) });
  };
  const lookup = makeValidatingLookup(policy.allowLocal === true, opts?.baseLookup);
  // Hosts written as IP literals or `localhost` carry no DNS ambiguity — the
  // operator sees exactly what is admitted, so the validating lookup is not
  // needed for them; the literal blocklist check below still applies.
  const explicitLocal = (host: string): boolean => host.replace(/\.$/, "").toLowerCase() === "localhost" || isLiteralIpHost(host);
  const permit = (host: string, port: number): boolean => allowed(host) && ports.has(port);

  // Plain HTTP: proxy requests arrive with an absolute-form URL.
  const onHttp = createProxyHttpHandler({ permit, refuse, explicitLocal, lookup });

  const server: Server = createServer(onHttp);
  // Upgraded CONNECT sockets leave node's connection tracking, so neither
  // close() nor closeAllConnections() reaps them — own their lifecycle
  // explicitly or shutdown hangs on live tunnels.
  const tunnels = new Set<Socket>();
  attachProxyConnectHandler(server, { mitm, permit, refuse, emit, explicitLocal, lookup, resolver, tunnels });

  return new Promise((resolve, reject) => {
    const range = opts?.portRange;
    let candidate = range?.low ?? 0;
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      resolve({
        port,
        get refusals() {
          return refusals;
        },
        setAllow(hosts) {
          allowed = hostMatcher([...hosts]);
        },
        secretStats: () => (mitm && mitm.rules.length > 0 ? resolver.stats() : undefined),
        close: () =>
          new Promise<void>((done) => {
            (
              server as unknown as {
                closeAllConnections?: (() => void) | undefined;
              }
            ).closeAllConnections?.();
            for (const socket of tunnels) socket.destroy();
            server.close(() => done());
          }),
      });
    };

    const tryListen = (): void => {
      server.listen(candidate, "127.0.0.1");
    };

    server.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      // In-range EADDRINUSE steps to the next candidate; anything else is a
      // real start failure. Outside a configured span the ephemeral bind does
      // not retry — port 0 collisions are not a meaningful failure mode.
      if (range && err.code === "EADDRINUSE" && candidate < range.high) {
        candidate += 1;
        tryListen();
        return;
      }
      settled = true;
      reject(range && err.code === "EADDRINUSE" ? new Error(`no free loopback port in sandbox proxy span ${range.low}-${range.high}`) : err);
    });
    server.once("listening", finish);
    tryListen();
  });
}
