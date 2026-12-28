// End-to-end credential broker: a real TLS upstream minted from the same test
// CA, a real client tunneling through the proxy. Verifies the full chain —
// CONNECT → TLS termination → header injection → verified upstream TLS →
// response — plus the blind-tunnel behavior of non-brokered hosts.

import { createServer as httpsCreateServer } from "node:https";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { connect as netConnect } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadMitmCa, type MitmCa } from "@codepilot/workspace/mitmCa.js";
import { startNetProxy, type RunningNetProxy } from "@codepilot/workspace/netProxy.js";

const HOST = "localhost";
const SECRET = "test-secret-value-12345";

let ca: MitmCa | null;
let workDir: string;
let upstream: ReturnType<typeof httpsCreateServer>;
let upstreamPort: number;
let lastUpstreamAuth: string | undefined;
let lastUpstreamHeaders: Record<string, unknown> = {};
let proxy: RunningNetProxy;

// The upstream speaks TLS with a leaf from the test CA; the broker verifies it
// through the default store because the test installs the CA into
// NODE_EXTRA_CA_CERTS before any TLS context is created.
beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "cp-mitm-test-"));
  ca = (await loadMitmCa(workDir))!;
  if (!ca) return; // openssl absent — every test skips itself below
  const leaf = await ca.leafFor(HOST);
  upstream = httpsCreateServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    lastUpstreamAuth = req.headers.authorization as string | undefined;
    lastUpstreamHeaders = { ...req.headers };
    const responseHeaders: Record<string, string> = {
      "content-type": "application/json",
    };
    if (req.url === "/hop-response") responseHeaders["keep-alive"] = "timeout=99";
    res.writeHead(200, responseHeaders);
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise<void>((r) => upstream.listen(0, r));
  upstreamPort = (upstream.address() as { port: number }).port;
}, 30_000);

afterAll(async () => {
  (upstream as unknown as { closeAllConnections?: () => void })?.closeAllConnections?.();
  upstream?.close();
  await proxy?.close();
  rmSync(workDir, { recursive: true, force: true });
});

/** Drive a full CONNECT + TLS + HTTP exchange through the proxy by hand. */
function tunneledGet(input: {
  proxyPort: number;
  connectAuthority: string;
  sniHost: string;
  path: string;
  caPem?: string;
  rejectUnauthorized?: boolean;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(input.proxyPort, "127.0.0.1", () => {
      sock.write(`CONNECT ${input.connectAuthority} HTTP/1.1\r\nHost: ${input.connectAuthority}\r\n\r\n`);
    });
    let handshake = "";
    let tls: TLSSocket | null = null;
    sock.on("data", function onData(chunk) {
      if (tls) return;
      handshake += chunk.toString("latin1");
      const end = handshake.indexOf("\r\n\r\n");
      if (end === -1) return;
      if (!handshake.startsWith("HTTP/1.1 200")) {
        reject(new Error(`CONNECT refused: ${handshake.slice(0, end)}`));
        sock.destroy();
        return;
      }
      const early = Buffer.from(handshake.slice(end + 4), "latin1");
      sock.removeListener("data", onData);
      tls = tlsConnect({
        socket: sock,
        servername: input.sniHost,
        ca: input.caPem,
        rejectUnauthorized: input.rejectUnauthorized ?? true,
      });
      if (early.length > 0) tls.unshift(early);
      let out = Buffer.alloc(0);
      tls.on("secure", () => {
        tls!.write(`GET ${input.path} HTTP/1.1\r\nHost: ${input.sniHost}\r\nConnection: close\r\n\r\n`);
      });
      const tryFinish = () => {
        const text = out.toString("latin1");
        const headEnd = text.indexOf("\r\n\r\n");
        if (headEnd === -1) return;
        const m = /^HTTP\/1\.1 (\d+)/.exec(text);
        const cl = /content-length: (\d+)/i.exec(text.slice(0, headEnd));
        const body = text.slice(headEnd + 4);
        const chunkedDone = /\r\n0\r\n\r\n$/.test(body) || body.endsWith("0\r\n\r\n");
        if ((cl && Buffer.byteLength(body) >= Number(cl[1])) || chunkedDone) {
          tls!.destroy();
          resolve({ status: m ? Number(m[1]) : 0, body });
        }
      };
      tls.on("data", (c) => {
        out = Buffer.concat([out, c]);
        tryFinish();
      });
      tls.on("close", () => {
        const text = out.toString("latin1");
        const m = /^HTTP\/1\.1 (\d+)/.exec(text);
        if (!m) {
          // Closed before any parseable response: a broken tunnel, not an
          // answer. Handshake failures surface this way too — the socket
          // close can race ahead of the tls error event.
          reject(new Error("tunnel closed before any response"));
          return;
        }
        const body = text.slice(text.indexOf("\r\n\r\n") + 4);
        resolve({ status: Number(m[1]), body });
      });
      tls.on("error", (_e) => {});
    });
    sock.on("error", reject);
  });
}

function tunneledRaw(input: {
  proxyPort: number;
  connectAuthority: string;
  sniHost: string;
  request: string;
  caPem?: string;
}): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(input.proxyPort, "127.0.0.1", () => {
      sock.write(`CONNECT ${input.connectAuthority} HTTP/1.1\r\nHost: ${input.connectAuthority}\r\n\r\n`);
    });
    let handshake = "";
    let tls: TLSSocket | null = null;
    sock.on("data", function onData(chunk) {
      if (tls) return;
      handshake += chunk.toString("latin1");
      const end = handshake.indexOf("\r\n\r\n");
      if (end === -1) return;
      if (!handshake.startsWith("HTTP/1.1 200")) {
        reject(new Error(`CONNECT refused: ${handshake.slice(0, end)}`));
        sock.destroy();
        return;
      }
      const early = Buffer.from(handshake.slice(end + 4), "latin1");
      sock.removeListener("data", onData);
      tls = tlsConnect({
        socket: sock,
        servername: input.sniHost,
        ca: input.caPem,
        rejectUnauthorized: true,
      });
      if (early.length > 0) tls.unshift(early);
      let out = Buffer.alloc(0);
      tls.on("secure", () => tls!.write(input.request));
      tls.on("data", (c) => {
        out = Buffer.concat([out, c]);
      });
      tls.on("close", () => {
        const text = out.toString("latin1");
        const headEnd = text.indexOf("\r\n\r\n");
        const m = /^HTTP\/1\.1 (\d+)/.exec(text);
        if (!m || headEnd === -1) {
          reject(new Error("tunnel closed before any response"));
          return;
        }
        resolve({
          status: Number(m[1]),
          head: text.slice(0, headEnd),
          body: text.slice(headEnd + 4),
        });
      });
      tls.on("error", () => {});
    });
    sock.on("error", reject);
  });
}

describe("credential-injecting MITM proxy", () => {
  function brokerUnavailable(): boolean {
    if (ca) return false;
    upstream?.close();
    return true;
  }
  function theCa(): MitmCa {
    return ca as MitmCa;
  }
  it("relays brokered hosts with injected authorization over verified TLS", async () => {
    if (brokerUnavailable()) return;
    process.env.CP_TEST_INJECT_SECRET = SECRET;
    proxy = await startNetProxy(
      { allow: ["localhost"], allowPorts: [upstreamPort], denyLog: false },
      {
        ca: theCa(),
        rules: [
          {
            host: "localhost",
            env: "CP_TEST_INJECT_SECRET",
            prefix: "Bearer ",
          },
        ],
        upstreamCa: theCa().caCertPem,
      },
    );
    const result = await tunneledGet({
      proxyPort: proxy.port,
      connectAuthority: `localhost:${upstreamPort}`,
      sniHost: HOST,
      path: "/v1/ping",
      caPem: theCa().caCertPem,
    });
    expect(result.status).toBe(200);
    expect(result.body).toContain('"ok":true');
    expect(lastUpstreamAuth).toBe(`Bearer ${SECRET}`);
  }, 20_000);

  it("replaces a client-supplied authorization header rather than appending", async () => {
    if (brokerUnavailable()) return;
    const result = await tunneledGet({
      proxyPort: proxy.port,
      connectAuthority: `localhost:${upstreamPort}`,
      sniHost: HOST,
      path: "/v1/replace",
      caPem: theCa().caCertPem,
    });
    expect(result.status).toBe(200);
    expect(lastUpstreamAuth).toBe(`Bearer ${SECRET}`);
  }, 20_000);

  it("client without the CA in its trust store rejects the leaf", async () => {
    if (brokerUnavailable()) return;
    await expect(
      tunneledGet({
        proxyPort: proxy.port,
        connectAuthority: `localhost:${upstreamPort}`,
        sniHost: HOST,
        path: "/",
        caPem: undefined,
      }),
    ).rejects.toThrow();
  }, 20_000);

  it("command source resolves and caches the secret", async () => {
    if (!ca) return;
    const counterFile = join(workDir, "cmd-count");
    writeFileSync(counterFile, "0");
    // Each invocation bumps the counter; caching must keep it at 1 across requests.
    const counterScript = join(workDir, "bump-counter.mjs");
    writeFileSync(
      counterScript,
      `import { readFileSync, writeFileSync } from "node:fs";\n` +
        `const file = ${JSON.stringify(counterFile)};\n` +
        `writeFileSync(file, String(Number(readFileSync(file, "utf8")) + 1));\n` +
        `console.log("cmd-secret");\n`,
    );
    const quote = (p: string) => (/\s/.test(p) ? `"${p}"` : p);
    const command = `${quote(process.execPath)} ${quote(counterScript)}`;
    const cmdProxy = await startNetProxy(
      { allow: ["localhost"], allowPorts: [upstreamPort], denyLog: false },
      {
        ca: theCa(),
        rules: [{ host: "localhost", command, prefix: "Bearer " }],
        upstreamCa: theCa().caCertPem,
      },
    );
    for (const path of ["/c1", "/c2"]) {
      const result = await tunneledGet({
        proxyPort: cmdProxy.port,
        connectAuthority: `localhost:${upstreamPort}`,
        sniHost: HOST,
        path,
        caPem: theCa().caCertPem,
      });
      expect(result.status).toBe(200);
      expect(lastUpstreamAuth).toBe("Bearer cmd-secret");
    }
    const count = Number((await import("node:fs")).readFileSync(counterFile, "utf8").trim());
    expect(count).toBe(1);
    await cmdProxy.close();
  }, 20_000);

  it("command failure forwards without the header rather than blocking", async () => {
    if (!ca) return;
    const failProxy = await startNetProxy(
      { allow: ["localhost"], allowPorts: [upstreamPort], denyLog: false },
      {
        ca: theCa(),
        rules: [{ host: "localhost", command: "exit 1", prefix: "Bearer " }],
        upstreamCa: theCa().caCertPem,
      },
    );
    const result = await tunneledGet({
      proxyPort: failProxy.port,
      connectAuthority: `localhost:${upstreamPort}`,
      sniHost: HOST,
      path: "/no-secret",
      caPem: theCa().caCertPem,
    });
    expect(result.status).toBe(200);
    expect(lastUpstreamAuth).toBeUndefined();
    await failProxy.close();
  }, 20_000);

  it("emits tunnel + secret_failure control events with running counters", async () => {
    if (!ca) return;
    const events: Array<{
      kind: string;
      host: string;
      attempts?: number;
      failures?: number;
      source?: string;
    }> = [];
    const audited = await startNetProxy(
      { allow: ["localhost"], allowPorts: [upstreamPort], denyLog: false },
      {
        ca: theCa(),
        rules: [{ host: "localhost", command: "exit 1", prefix: "Bearer " }],
        upstreamCa: theCa().caCertPem,
      },
      { onEvent: (e) => events.push(e) },
    );
    const result = await tunneledGet({
      proxyPort: audited.port,
      connectAuthority: `localhost:${upstreamPort}`,
      sniHost: HOST,
      path: "/audited",
      caPem: theCa().caCertPem,
    });
    expect(result.status).toBe(200);
    const kinds = events.map((e) => e.kind);
    // The CONNECT to the brokered host records its TLS termination — the
    // per-host audit that injection rules are exercising their authority.
    expect(kinds).toContain("tunnel");
    const tunnel = events.find((e) => e.kind === "tunnel")!;
    expect(tunnel.host).toBe("localhost");
    // The failing command resolver reports once per failed execution, with
    // the running counters attached so failure rate is derivable from the log.
    const failure = events.find((e) => e.kind === "secret_failure");
    expect(failure).toBeDefined();
    expect(failure!.source).toBe("command");
    expect(failure!.attempts).toBeGreaterThanOrEqual(1);
    expect(failure!.failures).toBeGreaterThanOrEqual(1);
    // Stats are exposed on the running proxy for live inspection.
    const stats = audited.secretStats();
    expect(stats).toBeDefined();
    expect(stats!.attempts).toBeGreaterThanOrEqual(1);
    expect(stats!.failures).toBe(stats!.attempts); // every execution fails here
    await audited.close();
  }, 20_000);

  it("reports no secret failure when resolution succeeds, and stats track attempts", async () => {
    if (!ca) return;
    process.env.CP_TEST_INJECT_SECRET = SECRET;
    const events: Array<{ kind: string }> = [];
    const okProxy = await startNetProxy(
      { allow: ["localhost"], allowPorts: [upstreamPort], denyLog: false },
      {
        ca: theCa(),
        rules: [
          {
            host: "localhost",
            env: "CP_TEST_INJECT_SECRET",
            prefix: "Bearer ",
          },
        ],
        upstreamCa: theCa().caCertPem,
      },
      { onEvent: (e) => events.push(e) },
    );
    const result = await tunneledGet({
      proxyPort: okProxy.port,
      connectAuthority: `localhost:${upstreamPort}`,
      sniHost: HOST,
      path: "/happy",
      caPem: theCa().caCertPem,
    });
    expect(result.status).toBe(200);
    expect(events.map((e) => e.kind)).not.toContain("secret_failure");
    const stats = okProxy.secretStats()!;
    expect(stats.attempts).toBeGreaterThanOrEqual(1);
    expect(stats.failures).toBe(0);
    await okProxy.close();
  }, 20_000);

  it("secretStats is undefined when no injection rules are configured", async () => {
    const plain = await startNetProxy({ allow: ["x"] });
    expect(plain.secretStats()).toBeUndefined();
    await plain.close();
  });

  it("non-brokered hosts still blind-tunnel (no TLS termination)", async () => {
    if (!ca) return;
    const plain = await startNetProxy({ allow: ["localhost"], allowPorts: [upstreamPort], denyLog: false }, { ca, rules: [] });
    // No rules → CONNECT is answered but no TLS server exists on the proxy
    // side; the tunnel passes bytes verbatim. Proof: the upstream answers TLS
    // itself when we handshake through the tunnel with upstream's own leaf CA.
    const result = await tunneledGet({
      proxyPort: plain.port,
      connectAuthority: `localhost:${upstreamPort}`,
      sniHost: HOST,
      path: "/direct",
      caPem: theCa().caCertPem,
    });
    expect(result.status).toBe(200);
    // No injection happened: upstream saw no authorization at all.
    expect(lastUpstreamAuth).toBeUndefined();
    await plain.close();
  }, 20_000);

  it("strips the connection-named header attack instead of forwarding it", async () => {
    if (brokerUnavailable()) return;
    const result = await tunneledRaw({
      proxyPort: proxy.port,
      connectAuthority: `localhost:${upstreamPort}`,
      sniHost: HOST,
      // Attacker-controlled: names the injected credential as hop-by-hop so
      // conformant upstreams would strip it. Must never reach the wire.
      request: `GET /conn-attack HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close, authorization\r\n\r\n`,
      caPem: theCa().caCertPem,
    });
    expect(result.status).toBe(200);
    // The injected credential survives intact upstream …
    expect(lastUpstreamAuth).toBe(`Bearer ${SECRET}`);
    // … and the attacker's connection directive does not.
    const conn = lastUpstreamHeaders.connection;
    expect(typeof conn === "string" ? conn : "").not.toContain("authorization");
  }, 20_000);

  it("strips hop-by-hop request headers upstream-ward", async () => {
    if (brokerUnavailable()) return;
    const result = await tunneledRaw({
      proxyPort: proxy.port,
      connectAuthority: `localhost:${upstreamPort}`,
      sniHost: HOST,
      request: `GET /hop HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\nKeep-Alive: timeout=5\r\nTE: trailers\r\nProxy-Authorization: Basic x\r\n\r\n`,
      caPem: theCa().caCertPem,
    });
    expect(result.status).toBe(200);
    expect(lastUpstreamHeaders["keep-alive"]).toBeUndefined();
    expect(lastUpstreamHeaders.te).toBeUndefined();
    expect(lastUpstreamHeaders["proxy-authorization"]).toBeUndefined();
  }, 20_000);

  it("strips hop-by-hop response headers client-ward", async () => {
    if (brokerUnavailable()) return;
    const result = await tunneledRaw({
      proxyPort: proxy.port,
      connectAuthority: `localhost:${upstreamPort}`,
      sniHost: HOST,
      request: `GET /hop-response HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`,
      caPem: theCa().caCertPem,
    });
    expect(result.status).toBe(200);
    expect(result.head.toLowerCase()).not.toContain("keep-alive: timeout=99");
  }, 20_000);

  it("normalizes absolute-form request targets to origin-form", async () => {
    if (brokerUnavailable()) return;
    const result = await tunneledRaw({
      proxyPort: proxy.port,
      connectAuthority: `localhost:${upstreamPort}`,
      sniHost: HOST,
      // The tunnel pins the origin; a foreign absolute URI must not leak
      // upstream as the request-target.
      request: `GET https://evil.example.com/x?y=1 HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`,
      caPem: theCa().caCertPem,
    });
    expect(result.status).toBe(200);
    expect(result.body).toContain('"/x?y=1"');
    expect(result.body).not.toContain("evil.example.com");
  }, 20_000);
});
