// Enforcement-probe acceptance: backend detection must EARN its "full" claim
// through a functional write pair (inside-write lands, outside-write denied),
// and degrade honestly when the jail does not actually hold. Uses the real
// host backend on macOS/Linux CI; the negative path is portable everywhere.
import { describe, expect, it } from "vitest";
import {
  detectSandboxBackend,
  detectSandboxEnforcement,
  probeFilesystemEnforcement,
} from "@codepilot/sandbox";

describe("sandbox enforcement probe", () => {
  it("never claims enforcement for backends declared partial by construction", () => {
    expect(probeFilesystemEnforcement("none")).toBe(false);
    expect(probeFilesystemEnforcement("landlock")).toBe(false);
    expect(probeFilesystemEnforcement("win32-jobobject")).toBe(false);
  });

  it("degrades to partial when the jail cannot execute (probe of an absent backend)", () => {
    // bwrap forced on macOS / seatbelt forced on Linux: the binary is absent,
    // the inside-write never lands, and enforcement MUST NOT be claimed.
    const absentBackend = process.platform === "darwin" ? "bwrap" : "seatbelt";
    expect(probeFilesystemEnforcement(absentBackend)).toBe(false);
    const det = detectSandboxEnforcement(absentBackend);
    expect(det.enforcement).toBe("partial");
    expect(det.missing).toContain("filesystem-write-unverified");
  });

  it("earns the full claim on the host backend when the jail really holds", () => {
    const backend = detectSandboxBackend();
    if (backend === "none" || backend === "landlock" || backend === "win32-jobobject") return;
    // The host has a real backend: probe proves inside-write lands AND
    // outside-write is denied — enforcement is earned evidence, not faith.
    expect(probeFilesystemEnforcement(backend)).toBe(true);
    expect(detectSandboxEnforcement(backend).enforcement).toBe("full");
  });
});
