// Unified permission-profile derivation. This is an explanation view over the
// already-resolved permission engine and sandbox policy — never a parallel
// permission system and never an input to authorization decisions.

import type { PermissionMode } from "@codepilot/contracts/modes.js";
import type { PermissionProfile } from "@codepilot/contracts/permissions.js";
import type { ResolvedSandbox, SandboxBackend, SandboxMissingCapability } from "@codepilot/contracts/sandbox.js";

export interface PermissionProfileInput {
  permissionMode: PermissionMode;
  sandbox: ResolvedSandbox;
  backend: SandboxBackend;
  enforcement: "full" | "partial" | "unavailable";
  missing?: readonly SandboxMissingCapability[] | undefined;
  /** True when the high-risk-model guard is ignoring persisted allow rules. */
  ignoringPersistedAllows?: boolean | undefined;
  /** True when the auto classifier is configured for this session. */
  classifierActive?: boolean | undefined;
}

function permissionSummary(mode: PermissionMode, classifierActive: boolean): string {
  switch (mode) {
    case "ask":
      return "Every unmatched tool call requires approval.";
    case "auto-edit":
      return "Ordinary workspace edits are automatic; shell, network, sensitive paths, and other risky effects still require approval.";
    case "yolo":
      return "Unmatched tool calls are automatic; hard sensitive-path and explicit deny floors still apply.";
    case "auto":
      return classifierActive
        ? "The permission classifier may auto-approve benign calls; risky or uncertain calls still require approval."
        : "Auto mode is selected, but no classifier is active; uncertain calls fall back to approval.";
    case "dont-ask":
      return "Unmatched tool calls are denied rather than prompted; explicit allows still apply.";
  }
}

function sandboxSummary(input: PermissionProfileInput): string {
  const sandbox = input.sandbox;
  if (sandbox.mode === "off") return "OS sandboxing is off; tool-level sensitive-path floors still apply.";
  const backend = input.enforcement === "unavailable" ? "no usable OS backend" : `${input.backend} backend with ${input.enforcement} enforcement`;
  if (sandbox.mode === "read-only") return `Read-only OS sandbox through ${backend}.`;
  return `Workspace-write OS sandbox through ${backend}; writes outside approved roots remain confined.`;
}

function networkSummary(sandbox: ResolvedSandbox): string {
  switch (sandbox.networkPolicy.mode) {
    case "off":
      return "Network access is blocked for sandboxed shell commands.";
    case "full":
      return "Network access is allowed.";
    case "proxy": {
      const count = sandbox.networkPolicy.allow.length;
      const posture =
        sandbox.proxyEnforcement === "enforced"
          ? "OS-enforced egress proxy"
          : sandbox.proxyEnforcement === "best-effort"
            ? "best-effort egress proxy"
            : "egress proxy without OS enforcement";
      return count === 0
        ? `Network uses a ${posture} with no allowed hosts.`
        : `Network uses a ${posture}; ${count} host pattern${count === 1 ? "" : "s"} allowed.`;
    }
  }
}

/** Derive the cross-client explanation profile for the current enforcement
 * posture. Inputs must already be the live resolved policy; this function does
 * no probing and grants no authority by itself. */
export function resolvePermissionProfile(input: PermissionProfileInput): PermissionProfile {
  const warnings: string[] = [];
  if (input.enforcement !== "full" && input.sandbox.mode !== "off") {
    warnings.push(`Sandbox enforcement is ${input.enforcement}.`);
  }
  if (input.ignoringPersistedAllows) {
    warnings.push("Persisted allow rules are being ignored for the current high-risk model.");
  }
  if ((input.missing ?? []).includes("network-proxy-os-enforcement")) {
    warnings.push("The network proxy is not OS-enforced; a raw socket can bypass cooperative proxy settings.");
  }
  return {
    permissionMode: input.permissionMode,
    sandboxMode: input.sandbox.mode,
    backend: input.backend,
    enforcement: input.enforcement,
    missing: [...(input.missing ?? [])],
    network: {
      mode: input.sandbox.networkPolicy.mode,
      allowCount: input.sandbox.networkPolicy.allow.length,
      ...(input.sandbox.proxyEnforcement !== undefined ? { enforcement: input.sandbox.proxyEnforcement } : {}),
      ...(input.sandbox.networkPolicy.defaulted !== undefined ? { defaulted: input.sandbox.networkPolicy.defaulted } : {}),
    },
    filesystem: {
      strictReadModel: input.sandbox.strictReadModel === true,
      writableRootCount: input.sandbox.writableRoots.length,
      readableRootCount: input.sandbox.readableRoots?.length ?? 0,
      protectedSubpathCount: input.sandbox.protectedSubpaths.length,
    },
    classifierActive: input.classifierActive === true,
    ignoringPersistedAllows: input.ignoringPersistedAllows === true,
    summary: [permissionSummary(input.permissionMode, input.classifierActive === true), sandboxSummary(input), networkSummary(input.sandbox)],
    warnings,
  };
}
