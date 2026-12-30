import { t } from "./i18n.js";
import { networkBlockedReason, networkProxyMissingReason } from "@codepilot/ui-kit";
import type { SandboxStatusInfo } from "./protocol/clientTypes.js";

export function sandboxMissingLabel(missing: string): string {
  switch (missing) {
    case "network-namespace":
      return t("network namespace");
    case "filesystem-write-unverified":
      return t("unverified filesystem write confinement");
    case "sensitive-read-floor-unverified":
      return t("unverified sensitive-read blocking");
    case "os-sandbox":
      return t("OS sandbox");
    case "network-proxy-os-enforcement":
      return t("OS-enforced network proxy");
    default:
      return missing;
  }
}

function sandboxNetworkLabel(status: SandboxStatusInfo): string | undefined {
  const network = status.network;
  if (!network) return undefined;
  if (network.mode === "off") return t("network blocked");
  if (network.mode === "full") return t("network unrestricted");
  if (network.enforcement === "best-effort") return t("network proxy cooperative");
  if (network.enforcement === "unavailable") return t("network proxy unavailable");
  const base = network.enforcement === "enforced" ? t("network proxied through allowlist") : t("network proxy configured");
  return `${base} (${network.allowCount})`;
}

/** Warning for a network proxy the OS sandbox cannot actually force traffic through. */
function cooperativeNetworkWarning(status: SandboxStatusInfo): string | null {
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

/** Concise persistent status for the sandbox settings row. */
export function sandboxStatusHint(status: SandboxStatusInfo | null): string | undefined {
  if (!status) return undefined;
  if (status.mode === "off") {
    return t("Sandbox is off; commands are not OS-confined.");
  }
  const capabilities = Array.isArray(status.missing) ? status.missing : [];
  const missing = capabilities.length > 0 ? capabilities.map(sandboxMissingLabel).join(", ") : "";
  const networkLabel = sandboxNetworkLabel(status);
  const readModel = status.readModel === "legacy" ? ` · ${t("legacy read model: reads outside the sensitive blacklist are not confined")}` : "";
  if (status.enforcement !== "full" && status.enforcement !== "partial" && status.enforcement !== "unavailable") {
    const base = `${t("Sandbox backend")}: ${status.backend} · ${t("enforcement unknown")}`;
    return networkLabel ? `${base} · ${networkLabel}` : base;
  }
  if (status.enforcement === "unavailable") {
    const base = missing
      ? `${t("No OS sandbox backend; restrictions are not enforced.")} ${t("Missing")}: ${missing}`
      : t("No OS sandbox backend; restrictions are not enforced.");
    return networkLabel ? `${base} · ${networkLabel}${readModel}` : `${base}${readModel}`;
  }
  if (status.enforcement === "partial") {
    const base = `${t("Sandbox backend")}: ${status.backend} · ${t("partial enforcement")}`;
    const network = capabilities.includes("network-namespace") ? ` ${t("Network egress is not OS-restricted.")}` : "";
    const detail = missing ? `${base} · ${t("Missing")}: ${missing}.${network}` : `${base}.${network}`;
    return networkLabel ? `${detail} · ${networkLabel}${readModel}` : `${detail}${readModel}`;
  }
  const base = `${t("Sandbox backend")}: ${status.backend} · ${t("full OS enforcement")}`;
  return networkLabel ? `${base} · ${networkLabel}${readModel}` : `${base}${readModel}`;
}

/** Warning for a transient notice after changing the sandbox posture. */
export function sandboxStatusWarning(status: SandboxStatusInfo): string | null {
  if (status.mode === "off") return null;
  const networkWarning = cooperativeNetworkWarning(status);
  const readWarning = status.readModel === "legacy" ? t("Read model is legacy: file reads outside the sensitive-path blacklist are not confined.") : null;
  if (status.enforcement === "full") {
    return [readWarning, networkWarning].filter(Boolean).join(" ") || null;
  }
  if (status.enforcement === "unavailable") {
    const base = status.unavailable
      ? t("No OS sandbox backend is available; bash will refuse to run (fail-closed).")
      : t("No OS sandbox backend is enforcing commands; filesystem and network restrictions are not enforced.");
    return base;
  }
  return [sandboxStatusHint(status), networkWarning].filter(Boolean).join(" ");
}

/** Warning to surface when a session opens or resumes. A fail-closed network
 * default on a fully enforcing backend is the normal posture and stays
 * visible in the settings hint; surfacing it on every new or resumed session
 * would nag about a state the user did not change. Conditions that weaken
 * enforcement or need attention still surface. */
export function sandboxSessionWarning(status: SandboxStatusInfo): string | null {
  const defaultedNetworkOff = status.network?.mode === "off" && status.network.defaulted === true;
  if (defaultedNetworkOff && status.enforcement === "full" && status.readModel !== "legacy") {
    return null;
  }
  return sandboxStatusWarning(status);
}

/** True when the operator weakened read confinement on purpose; the settings
 * UI uses it to keep the row highlighted even under full write enforcement. */
export function hasLegacyReadModel(status: SandboxStatusInfo | null): boolean {
  return status?.readModel === "legacy";
}
