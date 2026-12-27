import { describe, expect, it } from "vitest";
import type { SandboxStatus } from "@codepilot/core";
import { sandboxStatusNotice } from "../src/ui/app/sandboxStatus.js";

function status(patch: Partial<SandboxStatus>): SandboxStatus {
  return {
    mode: "workspace-write",
    unavailable: false,
    backend: "seatbelt",
    enforcement: "full",
    missing: [],
    network: { mode: "full", allowCount: 0 },
    ...patch,
  };
}

describe("sandboxStatusNotice", () => {
  it("explains partial enforcement without raw machine capability names", () => {
    const text = sandboxStatusNotice(
      status({
        backend: "landlock",
        enforcement: "partial",
        missing: ["network-namespace", "sensitive-read-floor-unverified"],
      }),
    );
    expect(text).toContain("partial");
    expect(text).toContain("network namespace");
    expect(text).toContain("unverified sensitive-read blocking");
    expect(text).toContain("Network egress is not restricted");
    expect(text).not.toContain("network-namespace");
  });

  it("distinguishes fail-closed unavailable from unenforced fallback", () => {
    expect(
      sandboxStatusNotice(
        status({
          backend: "none",
          enforcement: "unavailable",
          unavailable: true,
          missing: ["os-sandbox"],
        }),
      ),
    ).toContain("refused");
    expect(
      sandboxStatusNotice(
        status({
          backend: "none",
          enforcement: "unavailable",
          missing: ["os-sandbox"],
        }),
      ),
    ).toContain("not enforced");
  });

  it("warns when proxy restrictions are cooperative", () => {
    const text = sandboxStatusNotice(
      status({
        network: { mode: "proxy", enforcement: "best-effort", allowCount: 2 },
      }),
    );
    expect(text).toContain("Network proxy is cooperative");
    expect(text).toContain("raw sockets can bypass");
  });

  it("warns when proxy mode cannot be enforced", () => {
    const text = sandboxStatusNotice(
      status({
        network: { mode: "proxy", enforcement: "unavailable", allowCount: 1 },
      }),
    );
    expect(text).toContain("Network proxy cannot be enforced");
    expect(text).toContain("refused");
  });

  it("explains OS-enforced proxy posture in partial notices", () => {
    const text = sandboxStatusNotice(
      status({
        backend: "landlock",
        enforcement: "partial",
        missing: ["network-namespace"],
        network: { mode: "proxy", enforcement: "enforced", allowCount: 2 },
      }),
    );
    expect(text).toContain("network proxied through allowlist (2)");
  });

  it("stays quiet for off or full enforcement", () => {
    expect(sandboxStatusNotice(status({ mode: "off" }))).toBeNull();
    expect(sandboxStatusNotice(status({}))).toBeNull();
  });
});
