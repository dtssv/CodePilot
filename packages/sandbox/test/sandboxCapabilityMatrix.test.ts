// Coherence contract: the static capability matrix must agree with the
// runtime enforcement detection. The matrix is documentation-as-data; if a
// backend's implementation changes without updating the matrix, this test
// fails — the degradation surface can never silently drift from reality.

import { detectSandboxEnforcement, setWinAclNetProvisionedForTests } from "@codepilot/sandbox/backend.js";
import { backendCapabilities, networkDegradationNotes } from "@codepilot/sandbox/capabilityMatrix.js";
import { afterEach, describe, expect, it } from "vitest";

describe("backendCapabilities coherence", () => {
  afterEach(() => {
    setWinAclNetProvisionedForTests(null);
  });

  it("every backend entry carries degradation notes for non-enforced dimensions", () => {
    for (const backend of ["seatbelt", "bwrap", "landlock", "wsl-bwrap", "win32-acl", "win32-jobobject", "none"] as const) {
      const caps = backendCapabilities(backend);
      // Any dimension below "enforced" must be explained — the matrix is
      // worthless if it hides a gap by omission.
      const dims = [caps.filesystem, caps.network, caps.credentialMasking, caps.envScrub, caps.resourceLimits];
      const weakDims = dims.filter((d) => d !== "enforced").length;
      if (weakDims > 0) {
        expect(caps.degradations.length, `${backend} must explain its gaps`).toBeGreaterThan(0);
      }
    }
  });

  it("landlock honestly reports network as unenforced", () => {
    const caps = backendCapabilities("landlock");
    expect(caps.network).toBe("none");
    expect(caps.degradations.some((d) => d.includes("NETWORK NOT ENFORCED"))).toBe(true);
  });

  it("none backend is all-none with a fail-closed explanation", () => {
    const caps = backendCapabilities("none");
    expect(caps.filesystem).toBe("none");
    expect(caps.network).toBe("none");
    expect(caps.degradations.some((d) => d.includes("NO BACKEND"))).toBe(true);
  });

  it("win32-acl network is conditional on this machine's provisioning state", () => {
    setWinAclNetProvisionedForTests(true);
    const provisioned = backendCapabilities("win32-acl");
    expect(provisioned.network).toBe("enforced");
    expect(provisioned.degradations.some((d) => d.includes("provisioning-conditional"))).toBe(false);
    expect(networkDegradationNotes("win32-acl", true)).toEqual([]);

    setWinAclNetProvisionedForTests(false);
    const unprovisioned = backendCapabilities("win32-acl");
    expect(unprovisioned.network).toBe("none");
    expect(unprovisioned.degradations.some((d) => d.includes("setup-elevated"))).toBe(true);
    expect(networkDegradationNotes("win32-acl", true).join("\n")).toContain("setup-elevated");
  });

  it("matrix agrees with runtime detection on the network dimension", () => {
    // detectSandboxEnforcement reports network-namespace missing exactly when
    // the matrix says network is not enforced (landlock) — the two surfaces
    // must never contradict each other.
    for (const backend of ["landlock", "seatbelt", "bwrap", "win32-jobobject"] as const) {
      const detected = detectSandboxEnforcement(backend, {
        landlockPath: null,
      });
      const caps = backendCapabilities(backend);
      if (caps.network === "none") {
        expect(detected.missing).toContain("network-namespace");
      } else {
        expect(detected.missing).not.toContain("network-namespace");
      }
    }
  });
});
