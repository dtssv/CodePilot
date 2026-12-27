import { describe, expect, it } from "vitest";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { startNetProxy } from "@codepilot/workspace/netProxy.js";
import { networkEgressControl } from "../src/sessionNetworkGrant.js";

describe("bash network grant", () => {
  it("refuses an unknown host when nobody can approve it", async () => {
    const proxy = await startNetProxy({ allow: [], allowPorts: [80, 443] });
    try {
      const host: Record<string, unknown> = {
        cwd: process.cwd(),
        sandboxResolution: {
          ...resolveSandbox({ network: "proxy" }, process.cwd()),
          proxyUrl: `http://127.0.0.1:${proxy.port}`,
        },
        netProxy: proxy,
      };
      host.setSandboxResolution = (value: unknown) => {
        host.sandboxResolution = value;
      };
      const egress = networkEgressControl(host);
      expect(await egress.approve(["blocked.example"], "curl https://blocked.example")).toBe(false);
      expect(host.sandboxResolution.networkPolicy.allow).toEqual([]);
    } finally {
      await proxy.close();
    }
  });

  it("opens a refused host for one retry and then drops a once grant", async () => {
    const proxy = await startNetProxy({ allow: [], allowPorts: [80, 443] });
    try {
      const host: Record<string, unknown> = {
        cwd: process.cwd(),
        sandboxResolution: {
          ...resolveSandbox({ network: "proxy" }, process.cwd()),
          proxyUrl: `http://127.0.0.1:${proxy.port}`,
        },
        netProxy: proxy,
        onPermissionRequest: async () => "allow" as const,
      };
      host.setSandboxResolution = (value: unknown) => {
        host.sandboxResolution = value;
      };
      const egress = networkEgressControl(host);
      expect(await egress.approve(["docs.example.com"], "curl https://docs.example.com")).toBe(true);
      expect(host.sandboxResolution.networkPolicy.allow).toContain("docs.example.com");
      egress.releaseOnce();
      expect(host.sandboxResolution.networkPolicy.allow).not.toContain("docs.example.com");
    } finally {
      await proxy.close();
    }
  });
});
