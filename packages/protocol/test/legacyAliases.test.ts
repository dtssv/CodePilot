/** Legacy flat RPC names must keep reaching their namespaced successors so
 * pre-namespace clients survive a daemon upgrade. The alias is a pure name
 * rewrite — params and results pass through unchanged. */

import { describe, expect, it } from "vitest";
import { Peer, type RpcTransport } from "../src/rpc.js";
import { canonicalMethod, legacyNamesFor, LEGACY_METHOD_ALIASES } from "../src/server/legacyAliases.js";
import { registerMethod } from "../src/server/typedRegister.js";

function makeTransportPair(): { aToB: RpcTransport; bToA: RpcTransport } {
  const aBuffer: string[] = [];
  const bBuffer: string[] = [];
  let aWaiter: ((line: string | null) => void) | null = null;
  let bWaiter: ((line: string | null) => void) | null = null;
  let aClosed = false;
  let bClosed = false;

  return {
    aToB: {
      write: (line) => {
        if (bWaiter) {
          const w = bWaiter;
          bWaiter = null;
          w(line.replace(/\n$/, ""));
        } else {
          bBuffer.push(line.replace(/\n$/, ""));
        }
      },
      readLine: () => {
        if (aClosed) return Promise.resolve(null);
        if (aBuffer.length > 0) return Promise.resolve(aBuffer.shift()!);
        return new Promise((resolve) => (aWaiter = resolve));
      },
      close: () => {
        aClosed = true;
        if (aWaiter) {
          const w = aWaiter;
          aWaiter = null;
          w(null);
        }
      },
    },
    bToA: {
      write: (line) => {
        if (aWaiter) {
          const w = aWaiter;
          aWaiter = null;
          w(line.replace(/\n$/, ""));
        } else {
          aBuffer.push(line.replace(/\n$/, ""));
        }
      },
      readLine: () => {
        if (bClosed) return Promise.resolve(null);
        if (bBuffer.length > 0) return Promise.resolve(bBuffer.shift()!);
        return new Promise((resolve) => (bWaiter = resolve));
      },
      close: () => {
        bClosed = true;
        if (bWaiter) {
          const w = bWaiter;
          bWaiter = null;
          w(null);
        }
      },
    },
  };
}

describe("legacy RPC method aliases", () => {
  it("canonicalMethod resolves legacy names and passes canonical through", () => {
    expect(canonicalMethod("session/undo")).toBe("session/history/undo");
    expect(canonicalMethod("session/introspection/usage")).toBe("session/introspection/usage");
    expect(canonicalMethod("session/history/undo")).toBe("session/history/undo");
    expect(canonicalMethod("session/new")).toBe("session/new");
  });

  it("every alias target is a namespaced session method", () => {
    for (const target of Object.values(LEGACY_METHOD_ALIASES)) {
      expect(target.split("/").length).toBe(3);
    }
  });

  it("legacyNamesFor round-trips the map", () => {
    expect(legacyNamesFor("session/history/undo")).toEqual(["session/undo"]);
    expect(legacyNamesFor("session/lifecycle/reload")).toEqual(["session/reload"]);
    expect(legacyNamesFor("session/new")).toEqual([]);
  });

  it("registerMethod dual-binds legacy names to the same handler", async () => {
    const { aToB, bToA } = makeTransportPair();
    const server = new Peer({ transport: aToB, debug: false });
    const client = new Peer({ transport: bToA, debug: false });
    registerMethod<{ sessionId: string }, { ok: true }>(server, "session/history/undo", (p) => {
      expect(p.sessionId).toBe("s1");
      return { ok: true };
    });
    // Canonical name reaches the handler.
    await expect(client.request("session/history/undo", { sessionId: "s1" })).resolves.toEqual({ ok: true });
    // The pre-namespace flat name reaches the same handler with params intact.
    await expect(client.request("session/undo", { sessionId: "s1" })).resolves.toEqual({ ok: true });
    server.close();
    client.close();
  });
});
