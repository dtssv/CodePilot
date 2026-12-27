import { describe, expect, it } from "vitest";
import { setLocale } from "../src/i18n.js";
import type { SandboxStatusInfo } from "../src/protocol/clientTypes.js";
import { sandboxStatusHint, sandboxStatusWarning } from "../src/sandboxStatus.js";

setLocale("en");

function status(patch: Partial<SandboxStatusInfo>): SandboxStatusInfo {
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

describe("sandbox status presentation", () => {
  it("explains partial Landlock enforcement and missing network confinement", () => {
    const hint = sandboxStatusHint(
      status({
        backend: "landlock",
        enforcement: "partial",
        missing: ["network-namespace", "sensitive-read-floor-unverified"],
      }),
    );
    expect(hint).toContain("landlock");
    expect(hint).toContain("partial enforcement");
    expect(hint).toContain("network namespace");
    expect(hint).toContain("unverified sensitive-read blocking");
    expect(hint).toContain("Network egress is not OS-restricted");
  });

  it("warns when no backend enforces an active sandbox", () => {
    expect(
      sandboxStatusWarning(
        status({
          backend: "none",
          enforcement: "unavailable",
          missing: ["os-sandbox"],
        }),
      ),
    ).toContain("restrictions are not enforced");
  });

  it("warns when a proxy is only cooperative even on a full backend", () => {
    const warning = sandboxStatusWarning(
      status({
        network: { mode: "proxy", enforcement: "best-effort", allowCount: 2 },
      }),
    );
    expect(warning).toContain("cooperative");
    expect(warning).toContain("raw sockets");
  });

  it("warns when proxy mode cannot be enforced", () => {
    const warning = sandboxStatusWarning(
      status({
        network: { mode: "proxy", enforcement: "unavailable", allowCount: 1 },
      }),
    );
    expect(warning).toContain("cannot be enforced");
    expect(warning).toContain("refused");
  });

  it("includes the network posture in the persistent hint", () => {
    expect(
      sandboxStatusHint(
        status({
          network: { mode: "proxy", enforcement: "enforced", allowCount: 2 },
        }),
      ),
    ).toContain("network proxied through allowlist (2)");
    expect(
      sandboxStatusHint(
        status({
          network: { mode: "off", allowCount: 0 },
        }),
      ),
    ).toContain("network blocked");
  });

  it("does not claim full enforcement for an older status shape", () => {
    const legacy = { ...status({}) } as unknown as SandboxStatusInfo;
    delete (legacy as { enforcement?: string }).enforcement;
    expect(sandboxStatusHint(legacy)).toContain("enforcement unknown");
    expect(sandboxStatusHint(legacy)).not.toContain("full OS enforcement");
  });

  it("does not warn for an explicit off mode or full enforcement", () => {
    expect(sandboxStatusWarning(status({ mode: "off" }))).toBeNull();
    expect(sandboxStatusWarning(status({}))).toBeNull();
  });
});
