import { describe, expect, it } from "vitest";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";
import { resolvePermissionProfile } from "../src/permissionProfile.js";

function sandbox(overrides: Partial<ResolvedSandbox> = {}): ResolvedSandbox {
  return {
    mode: "workspace-write",
    network: true,
    networkPolicy: {
      mode: "proxy",
      allow: ["example.com"],
      allowPorts: [443],
      denyLog: true,
      defaulted: false,
    },
    writablePaths: [],
    tmpWrite: "private",
    privateTmpDir: "/tmp/project",
    scratchDir: "/tmp/scratch",
    fallback: "deny",
    writableRoots: ["/repo"],
    readableRoots: ["/opt/toolchain"],
    protectedSubpaths: ["/repo/.git/hooks"],
    strictReadModel: true,
    proxyEnforcement: "enforced",
    ...overrides,
  };
}

describe("resolvePermissionProfile", () => {
  it("summarizes the resolved posture without granting authority", () => {
    const profile = resolvePermissionProfile({
      permissionMode: "auto-edit",
      sandbox: sandbox(),
      backend: "seatbelt",
      enforcement: "full",
    });
    expect(profile.permissionMode).toBe("auto-edit");
    expect(profile.network).toMatchObject({
      mode: "proxy",
      allowCount: 1,
      enforcement: "enforced",
    });
    expect(profile.filesystem).toMatchObject({
      strictReadModel: true,
      writableRootCount: 1,
      readableRootCount: 1,
    });
    expect(profile.summary.join("\n")).toContain("Ordinary workspace edits are automatic");
    expect(profile.summary.join("\n")).toContain("1 host pattern allowed");
  });

  it("surfaces partial enforcement, ignored allows, and proxy degradation as warnings", () => {
    const profile = resolvePermissionProfile({
      permissionMode: "auto",
      classifierActive: true,
      ignoringPersistedAllows: true,
      sandbox: sandbox({ proxyEnforcement: "best-effort" }),
      backend: "landlock",
      enforcement: "partial",
      missing: ["network-proxy-os-enforcement"],
    });
    expect(profile.warnings).toContain("Sandbox enforcement is partial.");
    expect(profile.warnings).toContain("Persisted allow rules are being ignored for the current high-risk model.");
    expect(profile.warnings).toContain("The network proxy is not OS-enforced; a raw socket can bypass cooperative proxy settings.");
    expect(profile.summary.join("\n")).toContain("best-effort egress proxy");
  });

  it("describes fail-closed ask/deny modes without turning the profile into policy", () => {
    const profile = resolvePermissionProfile({
      permissionMode: "dont-ask",
      sandbox: sandbox({
        mode: "read-only",
        networkPolicy: {
          mode: "off",
          allow: [],
          allowPorts: [],
          denyLog: true,
        },
        network: false,
      }),
      backend: "none",
      enforcement: "unavailable",
    });
    expect(profile.summary.join("\n")).toContain("denied rather than prompted");
    expect(profile.summary.join("\n")).toContain("Read-only OS sandbox");
    expect(profile.summary.join("\n")).toContain("Network access is blocked");
  });
});
