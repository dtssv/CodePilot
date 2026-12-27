import { describe, expect, it } from "vitest";
import { setUiLocale } from "../src/locale.js";
import {
  permissionDeferredWhileTypingCopy,
  permissionPluginSourceCopy,
  sandboxEscalationAlwaysAllowCopy,
  sandboxEscalationRememberTitleCopy,
} from "../src/permissionCopy.js";

describe("permission copy", () => {
  it("defers approval until typing settles", () => {
    setUiLocale("en");
    expect(permissionDeferredWhileTypingCopy()).toBe("Approval waiting until you finish typing.");
  });

  it("names the plugin that requested approval", () => {
    expect(permissionPluginSourceCopy("fmt")).toBe('Requested by plugin "fmt".');
  });

  it("names only the fence an escalation scope widens instead of calling every retry unsandboxed", () => {
    expect(sandboxEscalationAlwaysAllowCopy()).toBe("Always allow unsandboxed");
    expect(sandboxEscalationAlwaysAllowCopy({ denialKind: "other", fullHostAccess: true })).toBe("Always allow unsandboxed");
    expect(sandboxEscalationAlwaysAllowCopy({ denialKind: "network", network: true, hosts: ["api.example.com"] })).toBe("Always allow network widening");
    expect(sandboxEscalationAlwaysAllowCopy({ denialKind: "read", read: true })).toBe("Always allow host reads");
    expect(sandboxEscalationAlwaysAllowCopy({ denialKind: "write", paths: ["/outside/out.txt"] })).toBe("Always allow these writes");
    expect(sandboxEscalationAlwaysAllowCopy({ denialKind: "network", network: true })).not.toContain("unsandboxed");
    expect(sandboxEscalationRememberTitleCopy({ denialKind: "read", read: true })).toBe("Remember this host-read widening for this session");
  });
});
