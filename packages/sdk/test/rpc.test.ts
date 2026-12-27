// Acceptance for the typed RPC client: compile-time usage, schema-derived
// types, reverse permission/question handling, event subscription, and the
// drift guard — all over a real loopback JSON-RPC pair with a scripted daemon.

import { Peer } from "@codepilot/protocol/rpc";
import { WireClient } from "@codepilot/protocol/wire-client";
import { describe, expect, it } from "vitest";
import { RpcClient } from "../src/rpc.js";

/** Cross-connected in-memory transport pair: what one writes the other reads. */
function loopbackPair() {
  type Queue = {
    lines: string[];
    waiting: Array<(l: string | null) => void>;
    closed: boolean;
  };
  const make = (): Queue => ({ lines: [], waiting: [], closed: false });
  const a = make();
  const b = make();
  const push = (q: Queue, line: string | null) => {
    if (line === null) {
      q.closed = true;
      for (const w of q.waiting.splice(0)) w(null);
      return;
    }
    const w = q.waiting.shift();
    if (w) w(line);
    else q.lines.push(line);
  };
  const transport = (mine: Queue, theirs: Queue) => ({
    write(line: string) {
      push(theirs, line);
    },
    async readLine() {
      const l = mine.lines.shift();
      if (l !== undefined) return l;
      if (mine.closed) return null;
      return new Promise<string | null>((resolve) => mine.waiting.push(resolve));
    },
    close() {
      push(theirs, null);
    },
  });
  return { clientT: transport(a, b), serverT: transport(b, a) };
}

/** Scripted daemon: implements the handshake and a minimal session surface,
 * records the exact method names the client invoked. */
async function scriptedDaemon(serverT: ReturnType<typeof loopbackPair>["serverT"]) {
  const peer = new Peer({ transport: serverT });
  const calls: string[] = [];
  peer.onRequest("initialize", () => {
    calls.push("initialize");
    return { protocolVersion: 1, capabilities: { tools: [], providers: [], modes: ["agent"], features: { task: true } } };
  });
  peer.onRequest("session/new", () => {
    calls.push("session/new");
    return { sessionId: "sess-1", instanceId: "inst-1", currentSeq: 0 };
  });
  peer.onRequest("prompt/send", () => {
    calls.push("prompt/send");
    // The daemon pushes one event notification back, like a real turn start.
    void peer.notify("event", {
      sessionId: "sess-1",
      event: { type: "status", status: "running" },
    });
    return { delivery: "started" };
  });
  peer.onRequest("session/eventsSince", () => {
    calls.push("session/eventsSince");
    return { events: [], currentSeq: 0, reset: false, instanceId: "inst-1" };
  });
  return { peer, calls };
}

async function connectPair(daemonOpts: Parameters<typeof scriptedDaemon>[0] extends never ? never : unknown) {
  const { clientT, serverT } = loopbackPair();
  const daemon = await scriptedDaemon(serverT);
  const client = await RpcClient.connect({
    peerFactory: {
      createPeer: async () => ({
        peer: new Peer({ transport: clientT }),
        close: () => clientT.close(),
      }),
    },
    ...(daemonOpts as object),
  });
  return { client, daemon };
}

describe("RpcClient typed surface", () => {
  it("handshakes and exposes server capabilities", async () => {
    const { client, daemon } = await connectPair({});
    expect(daemon.calls).toContain("initialize");
    expect(client.capabilities?.features).toMatchObject({ task: true });
    client.close();
  });

  it("drives session lifecycle with schema-derived types", async () => {
    const { client, daemon } = await connectPair({});
    const created = await client.sessionNew({ cwd: "/work" });
    // Compile-time usage: `sessionId` is typed from the wire schema, so a
    // rename in the schema fails this file's compile, not the test run.
    const id: string = created.sessionId;
    expect(id).toBe("sess-1");
    const accepted = await client.promptSend({
      sessionId: id,
      text: "go",
    } as never);
    expect(accepted).toMatchObject({ delivery: "started" });
    const since = await client.sessionEventsSince({
      sessionId: id,
      sinceSeq: 0,
    });
    expect(since.events).toEqual([]);
    expect(daemon.calls).toEqual(["initialize", "session/new", "prompt/send", "session/eventsSince"]);
    client.close();
  });

  it("routes session event notifications to the matching subscription only", async () => {
    const { client } = await connectPair({});
    const seen: unknown[] = [];
    const offWrong = client.onSessionEvent("other-session", (e) => seen.push(["wrong", e]));
    const off = client.onSessionEvent("sess-1", (e) => seen.push(e));
    await client.sessionNew({ cwd: "/work" });
    await client.promptSend({ sessionId: "sess-1", text: "go" } as never);
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual([{ type: "status", status: "running" }]);
    off();
    offWrong();
    client.close();
  });

  it("denies permission reverse-requests by default — unattended never hangs", async () => {
    const { client, daemon } = await connectPair({});
    // The daemon asks the client for permission; default policy must deny.
    const answer = (await daemon.peer.request("permission/request", {
      sessionId: "sess-1",
      requestId: "r1",
      toolName: "bash",
      input: {},
      reason: "test",
    })) as { decision: string };
    expect(answer).toEqual({ decision: "deny" });
    client.close();
  });

  it("services reverse permission requests with the registered handler", async () => {
    const { client, daemon } = await connectPair({
      onPermissionRequest: () => "always",
    });
    const answer = (await daemon.peer.request("permission/request", {
      sessionId: "sess-1",
      requestId: "r1",
      toolName: "bash",
      input: {},
      reason: "test",
    })) as { decision: string };
    expect(answer).toEqual({ decision: "always" });
    client.close();
  });

  it("normalizes every contract resolution for reverse permission requests", async () => {
    let next: unknown = "allow";
    const { client, daemon } = await connectPair({
      onPermissionRequest: () => next as never,
    });
    const ask = () =>
      daemon.peer.request("permission/request", {
        sessionId: "sess-1",
        requestId: "r1",
        toolName: "bash",
        input: {},
        reason: "test",
      });

    const cases: Array<[unknown, Record<string, unknown>]> = [
      ["allow", { decision: "allow" }],
      ["deny", { decision: "deny" }],
      ["always", { decision: "always" }],
      ["always-project", { decision: "always-project" }],
      ["always-user", { decision: "always-user" }],
      [
        { decision: "deny", feedback: "use the repo script instead" },
        { decision: "deny", feedback: "use the repo script instead" },
      ],
      [{ decision: "abort" }, { decision: "abort" }],
      // Values outside the closed resolution contract fail closed.
      ["once", { decision: "deny" }],
      ["decline", { decision: "deny" }],
    ];
    for (const [resolution, expected] of cases) {
      next = resolution;
      expect(await ask()).toEqual(expected);
    }
    client.close();
  });
});

describe("client wire validation", () => {
  it("rejects an invalid response instead of trusting its shape", async () => {
    const { clientT, serverT } = loopbackPair();
    const peer = new Peer({ transport: serverT });
    peer.onRequest("initialize", () => ({
      protocolVersion: 1,
      capabilities: { tools: [], providers: [], modes: ["agent"] },
    }));
    peer.onRequest("session/new", () => ({ sessionId: "sess-1" }));
    const client = await RpcClient.connect({
      peerFactory: {
        createPeer: async () => ({ peer: new Peer({ transport: clientT }), close: () => clientT.close() }),
      },
    });
    await expect(client.sessionNew({ cwd: "/work" })).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("invalid result for session/new"),
    });
    client.close();
  });

  it("drops invalid session events while still delivering valid ones", async () => {
    const { clientT, serverT } = loopbackPair();
    const peer = new Peer({ transport: serverT });
    peer.onRequest("initialize", () => ({
      protocolVersion: 1,
      capabilities: { tools: [], providers: [], modes: ["agent"] },
    }));
    const client = await RpcClient.connect({
      peerFactory: {
        createPeer: async () => ({ peer: new Peer({ transport: clientT }), close: () => clientT.close() }),
      },
    });
    const seen: unknown[] = [];
    client.onSessionEvent("sess-1", (event) => seen.push(event));
    await peer.notify("event", { sessionId: "sess-1", event: { type: "status" } });
    await peer.notify("event", { sessionId: "sess-1", event: { type: "not_a_real_event" } });
    await peer.notify("event", { sessionId: "sess-1", event: { type: "status", status: "running" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toEqual([{ type: "status", status: "running" }]);
    client.close();
  });
});

describe("schema drift guard", () => {
  it("every curated method exists on the generated wire client", () => {
    // Runtime mirror of the compile-time guarantee: if the schema drops or
    // renames a method the SDK curates, this list and the class above both
    // fail — the curated surface can never silently drift from the protocol.
    for (const m of [
      "sessionNew",
      "sessionResume",
      "sessionList",
      "sessionHistory",
      "sessionEventsSince",
      "sessionExport",
      "promptSend",
      "promptCancel",
      "promptResume",
      "permissionRespond",
      "questionRespond",
      "sessionHistoryBranchTree",
      "sessionHistoryBranch",
      "sessionHistoryFork",
      "sessionHistoryRewind",
    ] as const) {
      expect(typeof (RpcClient.prototype as never)[m], m).toBe("function");
      // …and the curated facade never invents methods the schema does not
      // have: every one delegates to a generated wire method of the same name.
      expect(typeof (WireClient.prototype as never)[m], m).toBe("function");
    }
  });
});
