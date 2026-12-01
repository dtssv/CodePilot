import { describe, expect, it } from "vitest";
import { proxyNetworkEnforcement, type SandboxBackend } from "@codepilot/core";
import { probeSandboxStatusWire } from "../src/server/sandboxWire.js";

describe("probeSandboxStatusWire", () => {
  it("carries the prospective network enforcement and missing capabilities", () => {
    const status = probeSandboxStatusWire("workspace-write", { network: "proxy" }, "/tmp");
    const expected = proxyNetworkEnforcement(status.backend as SandboxBackend);
    expect(status.network).toMatchObject({ mode: "proxy", enforcement: expected });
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
});
