import type { SandboxBackend, SandboxConfig, SandboxStatus } from "@codepilot/core";
import { buildSandboxUnavailable, detectSandboxEnforcement, resolveSandbox, proxyNetworkEnforcement } from "@codepilot/core";

/** Sandbox status shape exposed to remote clients. */
export type SandboxStatusWire = {
  mode: "off" | "workspace-write" | "read-only";
  unavailable: boolean;
  backend: SandboxBackend;
  enforcement: "full" | "partial" | "unavailable";
  missing: string[];
  /** Seatbelt read confinement posture; present only where it exists (macOS). */
  readModel?: "strict" | "open" | "legacy" | undefined;
  network?:
    | {
        mode: "off" | "full" | "proxy";
        enforcement?: "enforced" | "best-effort" | "unavailable" | undefined;
        defaulted?: boolean | undefined;
        allowCount: number;
        reason?: string | undefined;
      }
    | undefined;
  /** Configured read/write openings (sandbox.readablePaths/writablePaths). */
  openings?: { readable: string[]; writable: string[] } | undefined;
  reason?: { backend: SandboxBackend; platform: string; hint: string } | undefined;
};

export function toSandboxStatusWire(status: SandboxStatus): SandboxStatusWire {
  return {
    mode: status.mode,
    unavailable: status.unavailable,
    backend: status.backend,
    enforcement: status.enforcement,
    missing: [...status.missing],
    readModel: status.readModel,
    network: { ...status.network },
    openings: {
      readable: [...status.openings.readable],
      writable: [...status.openings.writable],
    },
    reason: status.reason
      ? {
          backend: status.reason.backend,
          platform: status.reason.platform,
          hint: status.reason.hint,
        }
      : undefined,
  };
}

/** Probe the host before a live session exists, using the persisted sandbox
 * config to infer fallback and network posture. */
export function probeSandboxStatusWire(mode: SandboxStatusWire["mode"], config?: SandboxConfig, cwd = process.cwd()): SandboxStatusWire {
  const probed = detectSandboxEnforcement();
  const reason = mode !== "off" && probed.backend === "none" ? buildSandboxUnavailable() : undefined;
  const policy = resolveSandbox({ ...config, mode }, cwd, {
    backend: probed.backend,
  });
  const networkEnforcement = policy.networkPolicy.mode === "proxy" ? proxyNetworkEnforcement(probed.backend) : undefined;
  const missing = [...probed.missing];
  let enforcement = probed.enforcement;
  if (
    policy.networkPolicy.mode === "proxy" &&
    (networkEnforcement === "best-effort" || networkEnforcement === "unavailable") &&
    !missing.includes("network-proxy-os-enforcement")
  ) {
    missing.push("network-proxy-os-enforcement");
    if (enforcement === "full") enforcement = "partial";
  }
  return {
    mode,
    unavailable: mode !== "off" && probed.backend === "none" && policy.fallback === "deny",
    backend: probed.backend,
    enforcement,
    missing,
    ...(process.platform === "darwin" || process.platform === "linux"
      ? {
          readModel: policy.strictReadModel === true ? ("strict" as const) : ("open" as const),
        }
      : {}),
    network: {
      mode: policy.networkPolicy.mode,
      enforcement: networkEnforcement,
      defaulted: policy.networkPolicy.defaulted,
      allowCount: policy.networkPolicy.allow.length,
    },
    openings: {
      readable: [...(policy.readableRoots ?? [])],
      writable: [...policy.writablePaths],
    },
    reason: reason
      ? {
          backend: reason.backend,
          platform: reason.platform,
          hint: reason.hint,
        }
      : undefined,
  };
}
