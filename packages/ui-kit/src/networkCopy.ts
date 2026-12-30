/** User-facing network posture copy shared by every client. */

import { t } from "./locale.js";

export function networkBlockedReason(backend: string): string {
  return t("Network is blocked because the {backend} sandbox cannot force traffic through the local proxy.", { backend });
}

export function networkProxyMissingReason(): string {
  return t("Network is blocked because the local allowlist proxy is not running.");
}

export const PACKAGE_REGISTRY_APPROVAL = "Allowing this package source also allows the other common package-registry hosts.";
