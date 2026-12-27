// DNS-rebinding TOCTOU evidence: a hostname whose answers flip between
// preflight (public) and connect (private) must fail closed at connect time.
// The counterfactual — an unvalidated lookup under the same flipping DNS —
// must reach the server, proving the harness can observe the attack.

import { createServer, type Server } from "node:http";
import type { lookup as dnsLookupCb } from "node:dns";
import { Agent } from "undici";
import { afterAll, describe, expect, it } from "vitest";

import { makeValidatingLookup } from "@codepilot/tools/webFetch.js";

type Addr = { address: string; family: number };
type LookupCb = (err: NodeJS.ErrnoException | null, address: string, family: number) => void;

/** A lookup impostor answering with fixed addresses — the rebinding attacker
 * controlled the answer at connect time. */
function fixedLookup(answers: string[]): typeof dnsLookupCb {
  const impl = (_hostname: string, options: unknown, callback: unknown): void => {
    // Mimic real dns.lookup semantics: all:true yields the array form,
    // otherwise the single (address, family) form.
    const addrs: Addr[] = answers.map((a) => ({ address: a, family: 4 }));
    const all = (options as { all?: boolean } | undefined)?.all === true;
    queueMicrotask(() => {
      if (all) {
        (callback as (e: null, a: Addr[]) => void)(null, addrs);
      } else {
        (callback as LookupCb)(null, addrs[0].address, addrs[0].family);
      }
    });
  };
  return impl as unknown as typeof dnsLookupCb;
}

describe("connect-time DNS validation", () => {
  let server: Server;
  let hits = 0;
  let port = 0;

  const startServer = async (): Promise<void> => {
    if (server) return;
    server = createServer((_req, res) => {
      hits++;
      res.end("internal-data");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  };

  afterAll(() => server?.close());

  it("blocks the connect when resolution flips to loopback after a public preflight", async () => {
    await startServer();
    const before = hits;
    // Connect-time resolution answers loopback — the rebinding end state.
    const lookup = makeValidatingLookup(false, fixedLookup(["127.0.0.1"]));
    const agent = new Agent({ connect: { lookup: lookup as never } });
    try {
      // Connect aimed at the victim port: if the loopback answer were used,
      // the request would hit the test server.
      const origPort = port;
      await expect(
        fetch(`http://rebinding.test:${origPort}/`, {
          dispatcher: agent,
        } as never),
      ).rejects.toThrow();
      expect(hits).toBe(before);
    } finally {
      await agent.close();
    }
  });

  it("counterfactual: the same flipping DNS reaches the server without validation", async () => {
    await startServer();
    const before = hits;
    const agent = new Agent({
      connect: { lookup: fixedLookup(["127.0.0.1"]) as never },
    });
    try {
      const res = await fetch(`http://rebinding.test:${port}/`, {
        dispatcher: agent,
      } as never);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("internal-data");
      expect(hits).toBe(before + 1);
    } finally {
      await agent.close();
    }
  });

  it("poisons the whole answer set when any address is blocked, even mixed", async () => {
    const lookup = makeValidatingLookup(false, fixedLookup(["8.8.8.8", "10.0.0.1"]));
    await expect(
      new Promise<void>((resolve, reject) => {
        lookup("mixed.test", {}, ((err: NodeJS.ErrnoException | null) => (err ? reject(err) : resolve())) as never);
      }),
    ).rejects.toThrow(/local\/private/);
  });

  it("passes pure public answer sets through", async () => {
    const lookup = makeValidatingLookup(false, fixedLookup(["8.8.8.8"]));
    const out = await new Promise<string>((resolve, reject) => {
      lookup("public.test", {}, ((err: NodeJS.ErrnoException | null, address: string) => (err ? reject(err) : resolve(address))) as never);
    });
    expect(out).toBe("8.8.8.8");
  });
});
