// Tunnel activation is a pure topology decision: the visible browser's egress
// must follow the daemon only when the daemon is remote. A loopback daemon
// already shares the machine — proxying would add a hop for zero benefit —
// and in-process bridge transports have no network position to share at all.

import { describe, expect, it } from "vitest";
import { maybeConfigureBrowserTunnel } from "../src/browser/tunnel.js";

interface Call {
  partition: string;
  proxyHost: string;
  proxyPort: number;
  token: string;
}

function fakeDesktop(result = true): {
  configureBrowserTunnel: (c: Call) => Promise<boolean>;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    configureBrowserTunnel: (c: Call) => {
      calls.push(c);
      return Promise.resolve(result);
    },
  };
}

describe("maybeConfigureBrowserTunnel", () => {
  it("points the agent partition at the daemon listener when the daemon is remote", async () => {
    const desktop = fakeDesktop();
    const outcome = await maybeConfigureBrowserTunnel({
      desktop,
      endpoint: { url: "ws://192.168.1.20:7700", token: "tok" },
      partition: "codepilot-agent",
    });
    expect(outcome).toBe("configured");
    expect(desktop.calls).toHaveLength(1);
    expect(desktop.calls[0]).toEqual({
      partition: "codepilot-agent",
      proxyHost: "192.168.1.20",
      proxyPort: 7700,
      token: "tok",
    });
  });

  it("skips a loopback daemon — the browser already shares its network", async () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      const desktop = fakeDesktop();
      const outcome = await maybeConfigureBrowserTunnel({
        desktop,
        endpoint: { url: `ws://${host}:7700`, token: "tok" },
        partition: "codepilot-agent",
      });
      expect(outcome).toBe("loopback");
      expect(desktop.calls).toHaveLength(0);
    }
  });

  it("skips honestly when there is no endpoint (in-process bridge)", async () => {
    const desktop = fakeDesktop();
    const outcome = await maybeConfigureBrowserTunnel({
      desktop,
      endpoint: undefined,
      partition: "codepilot-agent",
    });
    expect(outcome).toBe("no-endpoint");
    expect(desktop.calls).toHaveLength(0);
  });

  it("skips honestly when the desktop bridge is absent (plain web)", async () => {
    const outcome = await maybeConfigureBrowserTunnel({
      desktop: undefined,
      endpoint: { url: "ws://192.168.1.20:7700", token: "tok" },
      partition: "codepilot-agent",
    });
    expect(outcome).toBe("no-bridge");
  });

  it("wss endpoints map the proxy port straight across (shared listener)", async () => {
    const desktop = fakeDesktop();
    await maybeConfigureBrowserTunnel({
      desktop,
      endpoint: { url: "wss://daemon.internal:443", token: "tok" },
      partition: "codepilot-agent",
    });
    expect(desktop.calls[0]?.proxyPort).toBe(443);
  });

  it("surfaces a refused configuration honestly", async () => {
    const desktop = fakeDesktop(false);
    const outcome = await maybeConfigureBrowserTunnel({
      desktop,
      endpoint: { url: "ws://192.168.1.20:7700", token: "tok" },
      partition: "codepilot-agent",
    });
    expect(outcome).toBe("refused");
  });
});
