// RemoteSession consumes server capabilities from the initialize handshake —
// hasFeature/missingFeatures gate, and a durable system_notice tells the user
// when the connected server lacks features the TUI exercises (new client,
// older server) instead of surfacing opaque RPC failures much later.

import { afterEach, describe, expect, it } from "vitest";
import { startWebSocketServer, type WebSocketServerHandle } from "@codepilot/protocol/ws";
import { RemoteSession } from "../src/remoteSession.js";

const noopBridges = {
  onPermissionRequest: async () => "deny" as const,
  onAskUser: async () => ({ answers: {} }) as never,
};

function capsWithFeatures(features: Record<string, boolean> | undefined) {
  return {
    tools: [],
    providers: [],
    modes: [],
    config: true,
    setModel: true,
    workspacePick: false,
    remoteControl: false,
    git: true,
    ...(features === undefined ? {} : { features }),
  };
}

function capabilityNotices(remote: RemoteSession) {
  return remote.getEvents().filter((e) => e.type === "system_notice" && (e as { kind?: string }).kind === "capability_mismatch");
}

describe("WS11 capability consumption", () => {
  let server: WebSocketServerHandle | undefined;
  afterEach(async () => {
    await server?.close().catch(() => {});
    server = undefined;
  });

  async function startWith(caps: unknown) {
    server = await startWebSocketServer({
      port: 0,
      auth: "none",
      defaultCwd: process.cwd(),
      allowedOrigins: ["*"],
      heartbeatMs: 0,
      capabilities: caps,
    } as never);
    return server;
  }

  it("full-feature server: no mismatch notice, hasFeature true", async () => {
    await startWith(
      capsWithFeatures({
        task: true,
        team: true,
        backgroundSubagents: true,
        mcp: true,
        hooks: true,
      }),
    );
    const remote = await RemoteSession.connect({
      url: server!.url,
      cwd: process.cwd(),
      ...noopBridges,
    });

    expect(remote.hasFeature("team")).toBe(true);
    expect(remote.missingFeatures(["team", "hooks"])).toEqual([]);
    expect(capabilityNotices(remote)).toHaveLength(0);
    await remote.lifecycle.dispose();
  });

  it("degraded server: notice names exactly the missing features", async () => {
    // team present-but-false and hooks absent entirely — both mean unsupported.
    await startWith(
      capsWithFeatures({
        task: true,
        team: false,
        backgroundSubagents: true,
        mcp: true,
      }),
    );
    const remote = await RemoteSession.connect({
      url: server!.url,
      cwd: process.cwd(),
      ...noopBridges,
    });

    expect(remote.hasFeature("team")).toBe(false);
    expect(remote.hasFeature("task")).toBe(true);
    expect(remote.missingFeatures(["task", "team", "hooks"])).toEqual(["team", "hooks"]);

    const notices = capabilityNotices(remote);
    expect(notices).toHaveLength(1);
    const text = (notices[0] as { text: string }).text;
    expect(text).toContain("team");
    expect(text).toContain("hooks");
    expect(text).not.toContain("backgroundSubagents");
    await remote.lifecycle.dispose();
  });

  it("pre-features server: every exercised feature reported missing", async () => {
    // A server build old enough to have no features map at all.
    await startWith(capsWithFeatures(undefined));
    const remote = await RemoteSession.connect({
      url: server!.url,
      cwd: process.cwd(),
      ...noopBridges,
    });

    expect(remote.hasFeature("task")).toBe(false);
    const notices = capabilityNotices(remote);
    expect(notices).toHaveLength(1);
    const text = (notices[0] as { text: string }).text;
    for (const f of ["task", "team", "backgroundSubagents", "mcp", "hooks"]) {
      expect(text).toContain(f);
    }
    await remote.lifecycle.dispose();
  });

  it("reconnect to the same server does not duplicate the notice", async () => {
    await startWith(capsWithFeatures(undefined));
    const remote = await RemoteSession.connect({
      url: server!.url,
      cwd: process.cwd(),
      reconnectBackoffMs: 20,
      ...noopBridges,
    });
    expect(capabilityNotices(remote)).toHaveLength(1);

    remote.__dropSocketForTest();
    // A user-driven RPC self-heals; the reconnect re-captures capabilities.
    await remote.listSessions();
    await new Promise((r) => setTimeout(r, 200));

    expect(capabilityNotices(remote)).toHaveLength(1);
    await remote.lifecycle.dispose();
  });
});
