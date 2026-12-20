// Transient-error classification from error messages: shared by the agent
// turn loop, the task tool, and stop-verify so retry policy stays consistent.

import {
  classifyProviderFailure,
  isInvalidThinkingSignatureError,
  isTransientError,
  PROVIDER_STATUS_TOKEN,
  RETRYABLE_CLIENT_STATUS,
} from "./failure.js";

export { classifyProviderFailure, isInvalidThinkingSignatureError, isTransientError };
export type { ProviderFailureKind } from "./failure.js";

export type { ProviderFailoverKind } from "@codepilot/contracts/provider.js";
import type { ProviderFailoverKind } from "@codepilot/contracts/provider.js";

export { classifyFailover } from "@codepilot/contracts/provider.js";

/** Behaviour knob for quota failures in a fallback chain: whether an exhausted
 * quota on one provider cascades to the next (`"next"`) or fails the whole
 * request (`"fail"`, the conservative default — quota is usually account-wide,
 * so a same-account backup rarely helps). */
export type QuotaFailoverPolicy = "next" | "fail";

/** Whether a given failover class should cascade to the next provider in the
 * chain. Transient pressure (rate-limit / overload / 5xx / transport) always
 * cascades; quota is governed by {@link QuotaFailoverPolicy}; auth, invalid
 * requests, and anything unclassified never cascade — retrying them on a backup
 * only burns the chain with the same deterministic failure. */
export function shouldCascadeFailover(
  kind: ProviderFailoverKind,
  onQuota: QuotaFailoverPolicy = "fail",
): boolean {
  switch (kind) {
    case "rate_limit":
    case "overloaded":
    case "server_5xx":
    case "transport":
      return true;
    case "quota":
      return onQuota === "next";
    case "auth":
    case "invalid_request":
    case "other":
      return false;
  }
}
