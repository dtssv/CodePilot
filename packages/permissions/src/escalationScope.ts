// Derive the concrete widening of a sandbox-escalation retry from the denial
// that triggered it. Kept separate from the approval-card builder and the
// escalation adjudicator so both render/evaluate the same scope without a
// module cycle.

import { dirname } from "node:path";
import type { SandboxEscalationScope } from "@codepilot/contracts/permissions.js";
import type { SandboxDenialKind, SandboxNetworkWidening } from "@codepilot/contracts/sandbox.js";

function validKind(value: unknown): value is SandboxDenialKind {
  return value === "network" || value === "read" || value === "write" || value === "other";
}

function strings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((v): v is string => typeof v === "string" && v.length > 0);
  return out.length > 0 ? [...new Set(out)] : undefined;
}

/** Describe exactly which fence an escalation retry widens. `network` only
 * opens the network dimension — named hosts on the proxy allowlist, or host
 * network egress for one command when raw sockets/ICMP/DNS cannot use the
 * proxy (`networkWidening: "host-network"`, carried as a scope with no
 * `hosts`). `read` reopens host reads while writes stay jailed, `write` opens
 * the target path/dir, and only `other` (or a write denial with no
 * attributable target) drops the whole jail. */
export function escalationScopeFor(
  denialKind: SandboxDenialKind,
  opts?: { target?: string | undefined; hosts?: readonly string[] | undefined; networkWidening?: SandboxNetworkWidening | undefined },
): SandboxEscalationScope {
  const target = opts?.target && opts.target.length > 0 ? opts.target : undefined;
  if (denialKind === "network") {
    if (opts?.networkWidening === "host-network") {
      return {
        denialKind,
        ...(target ? { target } : {}),
        network: true,
      };
    }
    const hosts = [...new Set([...(target ? [target] : []), ...(opts?.hosts ?? [])])].filter((h) => h.length > 0);
    return {
      denialKind,
      ...(target ? { target } : {}),
      network: true,
      ...(hosts.length > 0 ? { hosts } : {}),
    };
  }
  if (denialKind === "read") return { denialKind, read: true, ...(target ? { target } : {}) };
  if (denialKind === "write" && target) {
    const dir = dirname(target);
    const paths = [...new Set([target, ...(dir && dir !== target ? [dir] : [])])];
    return { denialKind, target, paths };
  }
  return { denialKind, fullHostAccess: true };
}

/** Coerce a wire/input scope object into the canonical shape; returns
 * undefined when it does not carry a recognized denial kind. */
export function normalizeSandboxEscalationScope(value: unknown): SandboxEscalationScope | undefined {
  if (!value || typeof value !== "object") return undefined;
  const r = value as Record<string, unknown>;
  const kindValue = r.denialKind ?? r.kind;
  if (!validKind(kindValue)) return undefined;
  const kind = kindValue;
  const target = typeof r.target === "string" && r.target.length > 0 ? r.target : undefined;
  const hosts = strings(r.hosts);
  const paths = strings(r.paths);
  const network = r.network === true || kind === "network" || hosts !== undefined;
  const read = r.read === true || kind === "read";
  const fullHostAccess = r.fullHostAccess === true || kind === "other" || (kind === "write" && paths === undefined);
  return {
    denialKind: kind,
    ...(target ? { target } : {}),
    ...(network ? { network: true } : {}),
    ...(hosts ? { hosts } : {}),
    ...(read ? { read: true } : {}),
    ...(paths ? { paths } : {}),
    ...(fullHostAccess ? { fullHostAccess: true } : {}),
  };
}

/** Read the escalation scope carried on a synthetic approval-request input.
 * Supports the canonical `escalation_scope` object plus the flattened
 * `denial_kind` / `escalation_target` / `escalation_hosts` fields. */
export function escalationScopeFromInput(input: unknown): SandboxEscalationScope | undefined {
  if (!input || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  for (const key of ["escalation_scope", "escalationScope", "sandboxEscalationScope", "scope"] as const) {
    if (o[key] !== undefined) {
      const normalized = normalizeSandboxEscalationScope(o[key]);
      if (normalized) return normalized;
    }
  }
  const rawKind = o.denial_kind ?? o.denialKind ?? o.escalation_kind ?? o.escalationKind;
  if (!validKind(rawKind)) return undefined;
  const targetRaw = o.escalation_target ?? o.escalationTarget ?? o.target;
  const target = typeof targetRaw === "string" && targetRaw.length > 0 ? targetRaw : undefined;
  const hosts = strings(o.escalation_hosts ?? o.escalationHosts ?? o.hosts);
  const paths = strings(o.escalation_paths ?? o.escalationPaths ?? o.paths);
  const wideningRaw = o.escalation_network_widening ?? o.escalationNetworkWidening ?? o.networkWidening ?? o.network_widening;
  const networkWidening = wideningRaw === "host-network" || wideningRaw === "proxy-allowlist" ? (wideningRaw as SandboxNetworkWidening) : undefined;
  if (paths && paths.length > 0) {
    return normalizeSandboxEscalationScope({
      denialKind: rawKind,
      ...(target ? { target } : {}),
      ...(hosts ? { hosts } : {}),
      ...(paths ? { paths } : {}),
    });
  }
  return escalationScopeFor(rawKind, {
    ...(target !== undefined ? { target } : {}),
    ...(hosts !== undefined ? { hosts } : {}),
    ...(networkWidening !== undefined ? { networkWidening } : {}),
  });
}

/** Human-readable approval-card sentence for a scope. An unknown scope keeps
 * the legacy full-host warning; a known scope names only the fence that moves. */
export function describeSandboxEscalationScope(scope: SandboxEscalationScope | undefined): string {
  if (!scope) {
    return "SANDBOX ESCALATION: this command will run WITHOUT the OS sandbox (full host access for this one command).";
  }
  if (scope.fullHostAccess) {
    return "SANDBOX ESCALATION: this command will run WITHOUT the OS sandbox (full host access for this one command).";
  }
  if (scope.network) {
    const hosts = scope.hosts && scope.hosts.length > 0 ? scope.hosts.join(", ") : undefined;
    if (hosts) {
      return `SANDBOX ESCALATION: this command will retry with network access widened for ${hosts}; filesystem writes stay confined to the sandbox.`;
    }
    const target = scope.target ? ` (raw network/ICMP to ${scope.target}, bypassing the sandbox proxy)` : " (raw network/ICMP, bypassing the sandbox proxy)";
    return `SANDBOX ESCALATION: this command will retry with network access widened for this one command${target}; filesystem writes stay confined to the sandbox.`;
  }
  if (scope.read) {
    return "SANDBOX ESCALATION: this command will retry with host reads reopened; filesystem writes stay confined to the sandbox.";
  }
  if (scope.paths && scope.paths.length > 0) {
    return `SANDBOX ESCALATION: this command will retry with write access opened for ${scope.paths.join(", ")}; other writes stay confined to the sandbox.`;
  }
  return "SANDBOX ESCALATION: this command will retry with the failed sandbox fence widened for this one command.";
}
