import { t } from "../../i18n.js";
import { networkBlockedReason, networkProxyMissingReason } from "@codepilot/ui-kit";
import type { SandboxStatus } from "@codepilot/core";

function sandboxMissingLabel(missing: string): string {
  switch (missing) {
    case "network-namespace":
      return "network namespace";
    case "filesystem-write-unverified":
      return "unverified filesystem write confinement";
    case "sensitive-read-floor-unverified":
      return "unverified sensitive-read blocking";
    case "os-sandbox":
      return t("OS sandbox");
    case "network-proxy-os-enforcement":
      return t("OS-enforced network proxy");
    default:
      return missing;
  }
}

function networkLabel(status: SandboxStatus): string | null {
  const network = status.network;
  if (!network) return null;
  if (network.mode === "off") return "network blocked";
  if (network.mode === "full") return "network unrestricted";
  if (network.enforcement === "best-effort") return "network proxy cooperative";
  if (network.enforcement === "unavailable") return "network proxy unavailable";
  const base = network.enforcement === "enforced" ? "network proxied through allowlist" : "network proxy configured";
  return `${base} (${network.allowCount})`;
}

function cooperativeNetworkWarning(status: SandboxStatus): string | null {
  if (status.network?.reason) {
    if (status.network.mode === "off") return networkBlockedReason(status.backend);
    if (status.network.mode === "proxy") return networkProxyMissingReason();
    const backend = /^Network is blocked because the (.+) sandbox cannot force traffic through the local proxy\.$/.exec(status.network.reason)?.[1];
    return backend ? networkBlockedReason(backend) : t(status.network.reason);
  }
  if (status.network?.mode !== "proxy") return null;
  if (status.network.enforcement === "best-effort") {
    return t("Network proxy is cooperative; raw sockets can bypass it.");
  }
  if (status.network.enforcement === "unavailable") {
    return t("Network proxy cannot be enforced; sandboxed bash commands will be refused.");
  }
  return null;
}

function legacyReadModelWarning(status: SandboxStatus): string | null {
  if (status.readModel !== "legacy") return null;
  return t("Read model is legacy: file reads outside the sensitive-path blacklist are not confined.");
}

/** One-line user notice for incomplete OS sandbox enforcement. */
export function sandboxStatusNotice(status: SandboxStatus): string | null {
  if (status.mode === "off") return null;
  const networkWarning = cooperativeNetworkWarning(status);
  const readWarning = legacyReadModelWarning(status);
  if (status.enforcement === "full") {
    return [readWarning, networkWarning].filter(Boolean).join(" ") || null;
  }
  if (status.enforcement === "unavailable") {
    const consequence = status.unavailable ? "bash commands will be refused (fail-closed)" : "filesystem and network restrictions are not enforced";
    return `OS sandbox unavailable (${status.backend}) — ${consequence}.${status.reason?.hint ? ` ${status.reason.hint}` : ""}`;
  }
  const missing = status.missing.length > 0 ? ` Missing: ${status.missing.map(sandboxMissingLabel).join(", ")}.` : "";
  const network = status.missing.includes("network-namespace") ? ` ${t("Network egress is not restricted by the OS sandbox.")}` : "";
  const net = networkLabel(status) ? ` Network: ${networkLabel(status)}.` : "";
  const read = readWarning ? ` ${readWarning}` : "";
  return `OS sandbox enforcement is partial (backend ${status.backend}).${missing}${network}${net}${read}${networkWarning ? ` ${networkWarning}` : ""}`;
}
