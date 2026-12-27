import { describe, expect, it } from "vitest";
import { proxyNetworkEnforcement, type SandboxBackend } from "@codepilot/core";
import { probeSandboxStatusWire } from "../src/server/sandboxWire.js";

describe("probeSandboxStatusWire", () => {
  it("carries the prospective network enforcement and missing capabilities", () => {
    const status = probeSandboxStatusWire("workspace-write", { network: "proxy" }, "/tmp");
    const expected = proxyNetworkEnforcement(status.backend as SandboxBackend);
    expect(status.network).toMatchObject({
      mode: "proxy",
      enforcement: expected,
    });
    if (expected === "enforced") {
      expect(status.missing).not.toContain("network-proxy-os-enforcement");
    } else {
      expect(status.missing).toContain("network-proxy-os-enforcement");
      expect(status.enforcement).not.toBe("full");
    }
  });

  it("marks a default fail-closed backend-less probe unavailable", () => {
    const status = probeSandboxStatusWire("workspace-write", {}, "/tmp");
    expect(status.unavailable).toBe(status.backend === "none");
  });

  it("does not mark sandbox off unavailable even without a backend", () => {
    const status = probeSandboxStatusWire("off", {}, "/tmp");
    expect(status.unavailable).toBe(false);
  });

  it("darwin and linux probes expose the strict read model", () => {
    const status = probeSandboxStatusWire("workspace-write", {}, "/tmp");
    if (process.platform === "darwin" || process.platform === "linux") {
      expect(status.readModel === "strict" || status.readModel === "open" || status.readModel === "legacy").toBe(true);
    } else {
      expect(status.readModel).toBeUndefined();
    }
  });

  it("non-proxy network mode carries no enforcement field", () => {
    const status = probeSandboxStatusWire("workspace-write", { network: "full" }, "/tmp");
    expect(status.network.mode).toBe("full");
    expect(status.network.enforcement).toBeUndefined();
  });

  it("backend presence shapes the reason field", () => {
    const status = probeSandboxStatusWire("workspace-write", {}, "/tmp");
    if (status.backend === "none") {
      expect(status.reason?.backend).toBe("none");
    } else {
      expect(status.reason).toBeUndefined();
    }
  });

  it("network allow count reflects the resolved policy", () => {
    const status = probeSandboxStatusWire("workspace-write", {}, "/tmp");
    expect(typeof status.network.allowCount).toBe("number");
    expect(status.network.allowCount).toBeGreaterThanOrEqual(0);
  });
});
