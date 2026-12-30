/** Copy for approval prompts that every client must phrase identically. */

import type { PermissionProfile, SandboxEscalationScope } from "@codepilot/contracts/permissions.js";
import { t } from "./locale.js";

export function permissionDeferredWhileTypingCopy(): string {
  return t("Approval waiting until you finish typing.");
}

export function permissionPluginSourceCopy(pluginName: string): string {
  return t('Requested by plugin "{name}".', { name: pluginName });
}

/** Label for the session-scoped "always" grant on a sandbox-escalation card.
 * Only a denial that actually drops the whole jail may call itself
 * "unsandboxed"; narrowed network/read/write retries name the widening. */
export function sandboxEscalationAlwaysAllowCopy(scope?: SandboxEscalationScope): string {
  if (!scope || scope.fullHostAccess) return t("Always allow unsandboxed");
  if (scope.network) return t("Always allow network widening");
  if (scope.read) return t("Always allow host reads");
  if (scope.paths && scope.paths.length > 0) return t("Always allow these writes");
  return t("Always allow this widening");
}

/** Tooltip for the session-scoped "always" grant on a sandbox-escalation card. */
export function sandboxEscalationRememberTitleCopy(scope?: SandboxEscalationScope): string {
  if (!scope || scope.fullHostAccess) return t("Remember this unsandboxed pattern for this session");
  if (scope.network) return t("Remember this network widening for this session");
  if (scope.read) return t("Remember this host-read widening for this session");
  if (scope.paths && scope.paths.length > 0) return t("Remember this write widening for this session");
  return t("Remember this widening for this session");
}

function permissionModeSummaryCopy(profile: PermissionProfile): string {
  switch (profile.permissionMode) {
    case "ask":
      return t("Every unmatched tool call requires approval.");
    case "auto-edit":
      return t("Ordinary workspace edits are automatic; shell, network, sensitive paths, and other risky effects still require approval.");
    case "yolo":
      return t("Unmatched tool calls are automatic; hard sensitive-path and explicit deny floors still apply.");
    case "auto":
      return profile.classifierActive
        ? t("The permission classifier may auto-approve benign calls; risky or uncertain calls still require approval.")
        : t("Auto mode is selected, but no classifier is active; uncertain calls fall back to approval.");
    case "dont-ask":
      return t("Unmatched tool calls are denied rather than prompted; explicit allows still apply.");
  }
}

function sandboxSummaryCopy(profile: PermissionProfile): string {
  if (profile.sandboxMode === "off") return t("OS sandboxing is off; tool-level sensitive-path floors still apply.");
  const backend =
    profile.enforcement === "unavailable"
      ? t("no usable OS backend")
      : t("{backend} backend with {enforcement} enforcement", {
          backend: profile.backend,
          enforcement: profile.enforcement,
        });
  if (profile.sandboxMode === "read-only") return t("Read-only OS sandbox through {backend}.", { backend });
  return t("Workspace-write OS sandbox through {backend}; writes outside approved roots remain confined.", { backend });
}

function networkSummaryCopy(profile: PermissionProfile): string {
  switch (profile.network.mode) {
    case "off":
      return t("Network access is blocked for sandboxed shell commands.");
    case "full":
      return t("Network access is allowed.");
    case "proxy": {
      const count = profile.network.allowCount;
      const posture =
        profile.network.enforcement === "enforced"
          ? t("OS-enforced egress proxy")
          : profile.network.enforcement === "best-effort"
            ? t("best-effort egress proxy")
            : t("egress proxy without OS enforcement");
      if (count === 0) return t("Network uses a {posture} with no allowed hosts.", { posture });
      return count === 1
        ? t("Network uses a {posture}; 1 host pattern allowed.", { posture })
        : t("Network uses a {posture}; {count} host patterns allowed.", { posture, count: String(count) });
    }
  }
}

/** Localized explanation lines for a permission profile. Mirrors the
 * server-computed summary wording in the active UI locale. */
export function permissionProfileCopy(profile: PermissionProfile): { summary: string[]; warnings: string[] } {
  const warnings: string[] = [];
  if (profile.enforcement !== "full" && profile.sandboxMode !== "off") {
    warnings.push(t("Sandbox enforcement is {enforcement}.", { enforcement: profile.enforcement }));
  }
  if (profile.ignoringPersistedAllows) {
    warnings.push(t("Persisted allow rules are being ignored for the current high-risk model."));
  }
  if (profile.missing.includes("network-proxy-os-enforcement")) {
    warnings.push(t("The network proxy is not OS-enforced; a raw socket can bypass cooperative proxy settings."));
  }
  return {
    summary: [permissionModeSummaryCopy(profile), sandboxSummaryCopy(profile), networkSummaryCopy(profile)],
    warnings,
  };
}
