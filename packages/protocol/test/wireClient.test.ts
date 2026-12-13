// Generated wire client: the facade must forward each method to the wire path
// it was generated from, with params passed through untouched, and the untyped
// ratchet list must only ever shrink (a growing list means new server RPCs are
// being registered without schema-first types).

import { describe, expect, it } from "vitest";
import { UNTYPED_METHODS, WireClient } from "../src/generated/wireClient.js";

function recordingPeer() {
  const calls: Array<{ method: string; params: unknown }> = [];
  return {
    calls,
    peer: {
      request<TParams, TResult>(method: string, params: TParams): Promise<TResult> {
        calls.push({ method, params });
        return Promise.resolve(null as TResult);
      },
    },
  };
}

describe("generated WireClient", () => {
  it("forwards to the exact wire path with params untouched", async () => {
    const { peer, calls } = recordingPeer();
    const client = new WireClient(peer);
    const params = { sessionId: "s1", sinceSeq: 4 };
    await client.sessionEventsSince(params);
    expect(calls).toEqual([{ method: "session/eventsSince", params }]);
  });

  it("camelizes multi-segment wire paths into method names", async () => {
    const { peer, calls } = recordingPeer();
    const client = new WireClient(peer);
    await client.sessionPermissionsSetMode({ sessionId: "s", mode: "ask" });
    expect(calls[0]?.method).toBe("session/permissions/setMode");
  });

  it("types every registered RPC — the untyped list is empty and stays empty", () => {
    // All 159 registrations resolve to emittable types: named wireTypes,
    // verbatim-copyable inline literals, or typeof derivations through
    // server.ts's own import table. A non-empty list means a new RPC was
    // registered with a type shape the client cannot express — fix the type,
    // not this assertion.
    expect(UNTYPED_METHODS).toEqual([]);
  });
});
