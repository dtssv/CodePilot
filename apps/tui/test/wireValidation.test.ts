// TUI client-side protocol validation: invalid responses reject with an
// explicit RPC error, and invalid events are dropped fail-soft while valid
// events still reach the session mirror.

import { Peer } from "@codepilot/protocol/rpc";
import { describe, expect, it } from "vitest";
import { memoryTransportPair } from "../src/localProtocol.js";
import { RemoteSession } from "../src/remoteSession.js";

const noopBridges = {
  onPermissionRequest: async () => "deny" as const,
  onAskUser: async () => ({}) as never,
};

const validInit = {
  protocolVersion: 1,
  capabilities: { tools: [], providers: [], modes: ["agent"] },
};

function openTransport(pair: ReturnType<typeof memoryTransportPair>) {
  return async () => ({
    transport: pair.client,
    socket: { close: () => pair.close() },
  });
}

describe("TUI client wire validation", () => {
  it("rejects an invalid response instead of adopting its shape", async () => {
    const pair = memoryTransportPair();
    const server = new Peer({ transport: pair.server, debug: false });
    server.onRequest("initialize", () => validInit);
    server.onRequest("session/new", () => ({ sessionId: "s1" }));
    await expect(
      RemoteSession.connect({
        url: "loopback://invalid-result",
        cwd: process.cwd(),
        openTransport: openTransport(pair),
        ...noopBridges,
      }),
    ).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("invalid result for session/new"),
    });
    await server.close().catch(() => {});
    pair.close();
  });

  it("drops invalid events while still delivering valid ones", async () => {
    const pair = memoryTransportPair();
    const server = new Peer({ transport: pair.server, debug: false });
    server.onRequest("initialize", () => validInit);
    server.onRequest("session/new", () => ({ sessionId: "s1", instanceId: "i1", currentSeq: 0 }));
    const remote = await RemoteSession.connect({
      url: "loopback://invalid-event",
      cwd: process.cwd(),
      openTransport: openTransport(pair),
      ...noopBridges,
    });
    await server.notify("event", { sessionId: "s1", event: { type: "status" } });
    await server.notify("event", { sessionId: "s1", event: { type: "not_a_real_event" } });
    await server.notify("event", { sessionId: "s1", event: { type: "status", status: "running" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(remote.getEvents().filter((e) => e.type === "status")).toEqual([{ type: "status", status: "running" }]);
    await remote.lifecycle.dispose();
    await server.close().catch(() => {});
    pair.close();
  });
});
