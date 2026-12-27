/** Copy for approval prompts that every client must phrase identically. */

import type { SandboxEscalationScope } from "@codepilot/contracts/permissions.js";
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
