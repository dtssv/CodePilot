import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server, request as httpRequest } from "node:http";
import { startNetProxy, parseAuthority, type RunningNetProxy } from "../src/netProxy.js";
import { resolveSandbox, wrapCommand } from "@codepilot/sandbox/sandbox.js";

describe("parseAuthority", () => {
  it("splits host:port and defaults the port", () => {
    expect(parseAuthority("example.com:443", 443)).toEqual({
      host: "example.com",
      port: 443,
    });
    expect(parseAuthority("example.com", 443)).toEqual({
      host: "example.com",
      port: 443,
    });
    expect(parseAuthority("example.com", 80)).toEqual({
      host: "example.com",
      port: 80,
    });
  });

  it("handles IPv6 literals", () => {
    expect(parseAuthority("[::1]:8443", 443)).toEqual({
      host: "::1",
      port: 8443,
    });
    expect(parseAuthority("[::1]", 443)).toEqual({ host: "::1", port: 443 });
  });
});

describe("resolveSandbox network normalization", () => {
  const cwd = process.cwd();

  it("maps boolean true/false to full/off; undefined follows the enforced-proxy default", () => {
    expect(resolveSandbox({ network: true }, cwd).networkPolicy.mode).toBe("full");
    expect(resolveSandbox({ network: false }, cwd).networkPolicy.mode).toBe("off");
    const def = resolveSandbox(undefined, cwd, {
      backend: "seatbelt",
    }).networkPolicy;
    expect(def).toMatchObject({ mode: "proxy", defaulted: true });
    expect(resolveSandbox(undefined, cwd, { backend: "landlock" }).networkPolicy.mode).toBe("off");
    expect(resolveSandbox({ mode: "off" }, cwd).networkPolicy.mode).toBe("full");
    // String shorthands.
    expect(resolveSandbox({ network: "full" }, cwd).networkPolicy.mode).toBe("full");
    expect(resolveSandbox({ network: "off" }, cwd).networkPolicy.mode).toBe("off");
    expect(resolveSandbox({ network: "proxy" }, cwd).networkPolicy).toMatchObject({ mode: "proxy", allow: [] });
    expect(resolveSandbox({ network: "full" }, cwd).networkPolicy.defaulted).toBeUndefined();
    // Legacy `network` boolean field stays in sync (false only for "off").
    expect(resolveSandbox({ network: false }, cwd).network).toBe(false);
    expect(resolveSandbox({ network: true }, cwd).network).toBe(true);
  });

  it("carries the allowlist and defaults ports for proxy mode", () => {
    const s = resolveSandbox({ network: { mode: "proxy", allow: ["*.npmjs.org"] } }, cwd);
    expect(s.networkPolicy.mode).toBe("proxy");
    expect(s.networkPolicy.allow).toEqual(["*.npmjs.org"]);
    expect(s.networkPolicy.allowPorts).toEqual([80, 443]);
    // proxy mode still counts as network-enabled (no --unshare-net).
    expect(s.network).toBe(true);
  });
});

describe("wrapCommand proxy env injection", () => {
  const cwd = process.cwd();

  it("injects HTTP(S)_PROXY exports when a proxyUrl is set", () => {
    // Use workspace-write so wrapping runs (mode "off" short-circuits before
    // proxy injection), and fallback "allow-unsandboxed" so the result is the
    // proxy-injected command on *every* host — including CI runners that have
    // no OS sandbox (sandbox-exec / bwrap), where the default "deny" fallback
    // would otherwise replace it with a "[sandbox] denied" error command. We
    // only assert the env prefix, which is independent of the OS backend.
    const policy = {
      ...resolveSandbox(
        {
          network: { mode: "proxy", allow: ["x"] },
          fallback: "allow-unsandboxed",
        },
        cwd,
      ),
      proxyUrl: "http://127.0.0.1:12345",
    };
    const w = wrapCommand("curl https://x/", policy);
    // The inner command may be re-quoted by the OS backend (sandbox-exec /
    // bwrap), so assert on the variable names + proxy port, not exact quoting
    // or host. On Linux the slirp gateway rewrites the host to 10.0.2.2.
    expect(w.command).toContain("HTTP_PROXY=");
    expect(w.command).toContain("HTTPS_PROXY=");
    expect(w.command).toContain(":12345");
    expect(w.command).toContain("NO_PROXY=");
  });

  it("does not inject proxy env when policy is not proxy mode", () => {
    const policy = resolveSandbox({ network: true }, cwd);
    const w = wrapCommand("echo hi", policy);
    expect(w.command).not.toContain("HTTP_PROXY");
  });
});

describe("startNetProxy (end-to-end over loopback)", () => {
  let proxy: RunningNetProxy | null = null;
  let upstream: Server | null = null;

  afterEach(async () => {
    await proxy?.close();
    proxy = null;
    await new Promise<void>((done) => (upstream ? upstream.close(() => done()) : done()));
    upstream = null;
  });

  function startUpstream(): Promise<number> {
    upstream = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("hello-upstream");
    });
    return new Promise((resolve) => {
      upstream!.listen(0, "127.0.0.1", () => {
        const addr = upstream!.address();
        resolve(addr && typeof addr === "object" ? addr.port : 0);
      });
    });
  }

  /** Make a plain-HTTP request *through* the proxy to host:port/path. */
  function viaProxy(proxyPort: number, host: string, port: number, path: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: proxyPort,
          method: "GET",
          // Absolute-form request URI = proxy request.
          path: `http://${host}:${port}${path}`,
          headers: { host: `${host}:${port}` },
        },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  it("forwards allowed hosts and refuses the rest", async () => {
    const upstreamPort = await startUpstream();
    // Allow 127.0.0.1 on the upstream's port; deny everything else.
    proxy = await startNetProxy({
      allow: ["127.0.0.1"],
      allowPorts: [upstreamPort],
    });

    const ok = await viaProxy(proxy.port, "127.0.0.1", upstreamPort, "/");
    expect(ok.status).toBe(200);
    expect(ok.body).toBe("hello-upstream");

    const denied = await viaProxy(proxy.port, "blocked.example", upstreamPort, "/");
    expect(denied.status).toBe(403);
    // Refusal is recorded for surfacing to the model.
    expect(proxy.refusals).toContain("blocked.example");

    proxy.setAllow(["127.0.0.1", "blocked.example"]);
    const reopened = await viaProxy(proxy.port, "blocked.example", upstreamPort, "/");
    expect(reopened.status).not.toBe(403);
  });

  it("emits refusal control events with host and port through onEvent", async () => {
    const upstreamPort = await startUpstream();
    const events: Array<{ kind: string; host: string; port?: number }> = [];
    proxy = await startNetProxy({ allow: ["127.0.0.1"], allowPorts: [upstreamPort] }, undefined, { onEvent: (e) => events.push(e) });
    const denied = await viaProxy(proxy.port, "blocked.example", upstreamPort, "/");
    expect(denied.status).toBe(403);
    expect(events).toEqual([{ kind: "refusal", host: "blocked.example", port: upstreamPort }]);

    // Deduplicated per host: a second refusal of the same host does not
    // re-emit — the audit trail records the first occurrence.
    await viaProxy(proxy.port, "blocked.example", upstreamPort, "/");
    expect(events).toHaveLength(1);
  });

  it("refuses an allowed host on a non-allowed port", async () => {
    const upstreamPort = await startUpstream();
    proxy = await startNetProxy({ allow: ["127.0.0.1"], allowPorts: [1] });
    const denied = await viaProxy(proxy.port, "127.0.0.1", upstreamPort, "/");
    expect(denied.status).toBe(403);
  });
});
