// Egress-proxy SSRF evidence: an allowlisted domain whose resolution lands in
// private space must be refused at connect time — the proxy is otherwise a
// confused deputy reaching internal services on behalf of sandboxed commands.
// Consent shapes (literal `localhost`, allowLocal) must keep working.

import { createServer, type Server } from "node:http";
import { connect as netConnect } from "node:net";
import type { lookup as dnsLookupCb } from "node:dns";
import { afterAll, describe, expect, it } from "vitest";

import { startNetProxy, type RunningNetProxy } from "@codepilot/workspace/netProxy.js";

type Addr = { address: string; family: number };

function fixedLookup(answers: string[]): typeof dnsLookupCb {
  const impl = (_hostname: string, options: unknown, callback: unknown): void => {
    const addrs: Addr[] = answers.map((a) => ({ address: a, family: 4 }));
    const all = (options as { all?: boolean } | undefined)?.all === true;
    queueMicrotask(() => {
      if (all) {
        (callback as (e: null, a: Addr[]) => void)(null, addrs);
      } else {
        (callback as (e: null, a: string, f: number) => void)(null, addrs[0].address, addrs[0].family);
      }
    });
  };
  return impl as unknown as typeof dnsLookupCb;
}

function httpViaProxy(proxyPort: number, targetHost: string, targetPort: number): Promise<string> {
  return new Promise((resolve) => {
    const conn = netConnect(proxyPort, "127.0.0.1", () => {
      conn.write(`GET http://${targetHost}:${targetPort}/ HTTP/1.1\r\nHost: ${targetHost}\r\nConnection: close\r\n\r\n`);
    });
    let buf = "";
    conn.on("data", (d) => (buf += d.toString()));
    conn.on("close", () => resolve(buf));
    conn.on("error", () => resolve(buf));
    setTimeout(() => {
      conn.destroy();
      resolve(buf);
    }, 5000);
  });
}

describe("egress proxy SSRF guard", () => {
  let victim: Server;
  let victimPort = 0;
  const proxies: RunningNetProxy[] = [];

  const startVictim = async (): Promise<void> => {
    if (victim) return;
    victim = createServer((_req, res) => res.end("internal-victim-data"));
    await new Promise<void>((r) => victim.listen(0, "127.0.0.1", r));
    victimPort = (victim.address() as { port: number }).port;
  };

  afterAll(async () => {
    victim?.close();
    for (const p of proxies) await p.close();
  });

  it("refuses an internet-shaped allowlisted host whose DNS answers loopback", async () => {
    await startVictim();
    // victim.test is not a local-shaped name — the operator approved internet
    // egress for it, never loopback. Its (injected) DNS answers 127.0.0.1.
    const proxy = await startNetProxy({ allow: ["victim.test"], allowPorts: [victimPort] }, undefined, { baseLookup: fixedLookup(["127.0.0.1"]) });
    proxies.push(proxy);
    const out = await httpViaProxy(proxy.port, "victim.test", victimPort);
    expect(out).not.toContain("internal-victim-data");
  });

  it("counterfactual: the same shape with allowLocal reaches the victim", async () => {
    await startVictim();
    const proxy = await startNetProxy({ allow: ["victim.test"], allowPorts: [victimPort], allowLocal: true }, undefined, {
      baseLookup: fixedLookup(["127.0.0.1"]),
    });
    proxies.push(proxy);
    const out = await httpViaProxy(proxy.port, "victim.test", victimPort);
    expect(out).toContain("internal-victim-data");
  });

  it("literal IPs in the allowlist are explicit consent — no DNS deception exists", async () => {
    await startVictim();
    // The operator typed the address itself; nothing is hidden behind a name.
    // Non-canonical encodings (decimal/octal forms) are NOT this shape: they
    // fail isLiteralIpHost, fall into the validating lookup, and the system
    // resolver's own decoding of them is what gets blocked there.
    const proxy = await startNetProxy({
      allow: ["127.0.0.1"],
      allowPorts: [victimPort],
    });
    proxies.push(proxy);
    const out = await httpViaProxy(proxy.port, "127.0.0.1", victimPort);
    expect(out).toContain("internal-victim-data");
  });

  it("non-canonical IP encodings do not smuggle loopback past the guard", async () => {
    await startVictim();
    // 2130706433 is decimal for 127.0.0.1 — not a literal to the matcher, so
    // the validating lookup applies; the resolver decodes it inward and the
    // answer is poisoned.
    const proxy = await startNetProxy({
      allow: ["2130706433"],
      allowPorts: [victimPort],
    });
    proxies.push(proxy);
    const out = await httpViaProxy(proxy.port, "2130706433", victimPort);
    expect(out).not.toContain("internal-victim-data");
  });

  it("explicit localhost consent keeps working", async () => {
    await startVictim();
    const proxy = await startNetProxy({
      allow: ["localhost"],
      allowPorts: [victimPort],
    });
    proxies.push(proxy);
    const out = await httpViaProxy(proxy.port, "localhost", victimPort);
    expect(out).toContain("internal-victim-data");
  });
});
