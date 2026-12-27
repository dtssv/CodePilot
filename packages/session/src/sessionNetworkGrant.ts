// First-contact approval for hosts the session proxy refused. The proxy is the
// authority for which host was contacted; command output is not.

import { randomUUID } from "node:crypto";
import { alwaysPersistScope, isAlwaysGrant, normalizePermissionResolution } from "@codepilot/contracts/permissionResolution.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";
import { hostsForNetworkApproval, isPackageRegistryHost } from "@codepilot/permissions/packageRegistries.js";
import type { RunningNetProxy } from "@codepilot/workspace/netProxy.js";
import { persistSandboxNetworkAllow } from "./sessionHelpers.js";

export interface NetworkGrantHost {
  cwd: string;
  sandboxResolution: ResolvedSandbox;
  setSandboxResolution(value: ResolvedSandbox): void;
  netProxy: RunningNetProxy | null;
  onPermissionRequest?: ((req: PermissionRequest) => Promise<PermissionResolution>) | undefined;
}

const onceHosts = new WeakMap<NetworkGrantHost, Set<string>>();

function onceSet(host: NetworkGrantHost): Set<string> {
  let set = onceHosts.get(host);
  if (!set) {
    set = new Set();
    onceHosts.set(host, set);
  }
  return set;
}

function applyAllow(host: NetworkGrantHost, hosts: readonly string[]): void {
  const allow = new Set(host.sandboxResolution.networkPolicy.allow);
  for (const h of hosts) allow.add(h);
  const next = [...allow];
  host.setSandboxResolution({
    ...host.sandboxResolution,
    networkPolicy: { ...host.sandboxResolution.networkPolicy, allow: next },
  });
  host.netProxy?.setAllow(next);
}

export function networkEgressControl(host: NetworkGrantHost): {
  refusals(): readonly string[];
  approve(hosts: readonly string[], command: string): Promise<boolean>;
  releaseOnce(): void;
} {
  return {
    refusals: () => host.netProxy?.refusals ?? [],
    approve: (hosts, command) => approveRefusedHosts(host, hosts, command),
    releaseOnce: () => {
      const once = onceHosts.get(host);
      if (!once || once.size === 0) return;
      const kept = host.sandboxResolution.networkPolicy.allow.filter((h) => !once.has(h));
      once.clear();
      host.setSandboxResolution({
        ...host.sandboxResolution,
        networkPolicy: { ...host.sandboxResolution.networkPolicy, allow: kept },
      });
      host.netProxy?.setAllow(kept);
    },
  };
}

async function approveRefusedHosts(host: NetworkGrantHost, refused: readonly string[], command: string): Promise<boolean> {
  if (host.sandboxResolution.networkPolicy.mode !== "proxy") return false;
  if (!host.netProxy || !host.onPermissionRequest) return false;
  const hosts = hostsForNetworkApproval(refused);
  if (hosts.length === 0) return false;
  const registry = refused.some((h) => isPackageRegistryHost(h));
  const req: PermissionRequest = {
    requestId: `perm_net_${randomUUID()}`,
    toolName: "bash",
    input: { command },
    reason:
      `NETWORK DOMAIN: ${hosts[0]}. The sandbox proxy refused ${refused.join(", ")}.` +
      (registry ? " Allowing this package source also allows the other common package-registry hosts." : ""),
    networkDomain: {
      host: hosts[0]!,
      hosts,
      kind: "bash",
      rule: `bash(domain:${hosts[0]})`,
    },
  };
  let resolution: PermissionResolution;
  try {
    resolution = await host.onPermissionRequest(req);
  } catch {
    return false;
  }
  const answer = normalizePermissionResolution(resolution);
  if (answer.decision === "deny") return false;
  applyAllow(host, hosts);
  if (answer.decision === "allow") {
    const once = onceSet(host);
    for (const h of hosts) once.add(h);
  }
  const scope = alwaysPersistScope(answer.decision);
  if (scope) await persistSandboxNetworkAllow(hosts, scope, host.cwd);
  return answer.decision === "allow" || isAlwaysGrant(answer.decision);
}
