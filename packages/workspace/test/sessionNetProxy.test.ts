import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { describe, expect, it } from "vitest";
import { sessionStartNetProxyIfConfigured } from "../src/sessionNetProxy.js";

describe("sessionStartNetProxyIfConfigured", () => {
  it("starts the loopback proxy and rewrites the session sandbox proxy URL", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-netproxy-session-"));
    const base = resolveSandbox({ mode: "off" }, cwd);
    const host: Record<string, unknown> = {
      sandboxResolution: {
        ...base,
        networkPolicy: {
          ...base.networkPolicy,
          mode: "proxy" as const,
          allow: [],
          allowPorts: [80, 443],
          allowLocal: true,
        },
      },
      netProxy: null,
      mitmCa: null,
    };
    host.setNetProxy = (value: unknown) => {
      host.netProxy = value;
    };
    host.setMitmCa = (value: unknown) => {
      host.mitmCa = value;
    };
    host.setSandboxResolution = (value: unknown) => {
      host.sandboxResolution = value;
    };
    try {
      await sessionStartNetProxyIfConfigured(host);
      expect(host.netProxy).not.toBeNull();
      expect(host.sandboxResolution.proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(host.sandboxResolution.proxyEnforcement).toBeTruthy();
    } finally {
      await host.netProxy?.close();
    }
  });

  it("is a no-op outside proxy mode", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-netproxy-off-"));
    const host = {
      sandboxResolution: resolveSandbox({ mode: "off" }, cwd),
      netProxy: null,
      mitmCa: null,
    };
    await sessionStartNetProxyIfConfigured(host);
    expect(host.netProxy).toBeNull();
    expect(host.sandboxResolution.proxyUrl).toBeUndefined();
  });

  it("continues in plain proxy mode when credential injection is configured", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-netproxy-inject-"));
    const base = resolveSandbox({ mode: "off" }, cwd);
    const host: Record<string, unknown> = {
      sandboxResolution: {
        ...base,
        networkPolicy: {
          ...base.networkPolicy,
          mode: "proxy" as const,
          allow: [],
          allowPorts: [80, 443],
          allowLocal: true,
          inject: [{ host: "example.test", env: "EXAMPLE_TOKEN" }],
        },
      },
      netProxy: null,
      mitmCa: null,
    };
    host.setNetProxy = (value: unknown) => {
      host.netProxy = value;
    };
    host.setMitmCa = (value: unknown) => {
      host.mitmCa = value;
    };
    host.setSandboxResolution = (value: unknown) => {
      host.sandboxResolution = value;
    };
    try {
      await sessionStartNetProxyIfConfigured(host);
      expect(host.netProxy).not.toBeNull();
      expect(host.sandboxResolution.proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      await host.netProxy?.close();
    }
  });
});
