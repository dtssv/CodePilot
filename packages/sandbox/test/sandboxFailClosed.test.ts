// On backends that cannot confine writes, write-capable execution is
// REFUSED rather than silently run with a false sandboxed claim.
// Cross-platform via the backend forcing seam — the decision logic is
// platform-independent even though win32-jobobject is the trigger.
import { describe, expect, it } from "vitest";
import { filesystemEnforced } from "@codepilot/sandbox/capabilityMatrix.js";
import { resolveSandbox } from "@codepilot/sandbox/policyResolve.js";
import { wrapCommand } from "@codepilot/sandbox/wrap.js";

function policy(fallback?: "deny" | "allow-unsandboxed") {
  return resolveSandbox(
    {
      mode: "workspace-write",
      network: true,
      ...(fallback ? { fallback } : {}),
    },
    "/tmp/cp-failclosed-ws",
  );
}

describe("fail-closed on degraded backends", () => {
  it("matrix honesty: win32-jobobject cannot enforce filesystem, real backends can", () => {
    expect(filesystemEnforced("win32-jobobject")).toBe(false);
    expect(filesystemEnforced("none")).toBe(false);
    expect(filesystemEnforced("seatbelt")).toBe(true);
    expect(filesystemEnforced("bwrap")).toBe(true);
    expect(filesystemEnforced("landlock")).toBe(true);
  });

  it("win32-jobobject never claims sandboxed — default/deny fallback refuses the command", () => {
    const w = wrapCommand("echo hi", policy(), {
      backend: "win32-jobobject",
      landlockPath: null,
    });
    expect(w.sandboxed).toBe(false);
    expect(w.command).toContain("exit 126");
    expect(w.command).toContain("cannot enforce");
  });

  it("explicit deny fallback refuses identically", () => {
    const w = wrapCommand("echo hi", policy("deny"), {
      backend: "win32-jobobject",
      landlockPath: null,
    });
    expect(w.sandboxed).toBe(false);
    expect(w.command).toContain("exit 126");
  });

  it("allow-unsandboxed runs but NEVER claims confinement — warning names the gap", () => {
    const w = wrapCommand("echo hi", policy("allow-unsandboxed"), {
      backend: "win32-jobobject",
      landlockPath: null,
    });
    expect(w.sandboxed).toBe(false);
    expect(w.command).not.toContain("exit 126");
    expect(w.warning).toBeTruthy();
    expect(w.warning).toMatch(/cannot (confine|enforce)/);
  });

  it("enforcing backends are untouched by the gate — seatbelt still wraps sandboxed", () => {
    if (process.platform !== "darwin") return;
    const w = wrapCommand("echo hi", policy(), { backend: "seatbelt" });
    expect(w.sandboxed).toBe(true);
    expect(w.backend).toBe("seatbelt");
  });
});
