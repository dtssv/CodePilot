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

/** Failure class for provider failover: distinguishes errors worth trying on
 * another provider (rate_limit, overloaded, server_5xx, transport) from those
 * that fail identically everywhere (auth, invalid_request) and from quota. */
type ProviderFailoverKind =
  | "auth"
  | "invalid_request"
  | "quota"
  | "rate_limit"
  | "overloaded"
  | "server_5xx"
  | "transport"
  | "other";

/** Phrasings for an exhausted account quota/credit, as opposed to a transient
 * per-minute rate limit. Checked before the generic rate-limit family so an
 * "insufficient quota" message is not miscounted as a retryable rate limit. */
const QUOTA_PATTERNS: RegExp[] = [
  /quota|insufficient[_ ](?:quota|credit|funds|balance)|billing|out of credit|credit balance/i,
  /exceeded your current quota|insufficient_quota/i,
];

/** Transport-level failures (no HTTP status): network drops, DNS, timeouts. */
const TRANSPORT_PATTERNS: RegExp[] = [
  /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EPIPE|EAI_AGAIN|UND_ERR/,
  /network|fetch failed|socket|terminated|aborted by peer|other side closed/i,
  /timed? ?out|timeout|stream (?:ended|closed)|unexpected end|stream read failed|stream truncated/i,
];

/**
 * Classify a provider failure for failover routing. Framed HTTP status is
 * authoritative; quota phrasings win over a bare 429; status-less messages
 * fall back to pattern families; unrecognised → "other".
 */
export function classifyFailover(message: string): ProviderFailoverKind {
  const statusMatch = PROVIDER_STATUS_TOKEN.exec(message);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  const isQuota = QUOTA_PATTERNS.some((re) => re.test(message));

  if (status === 401 || status === 403) return "auth";
  if (status === 429) return isQuota ? "quota" : "rate_limit";
  if (status === 529) return "overloaded";
  if (status !== null && status >= 500 && status <= 599) return "server_5xx";
  if (status !== null && status >= 400 && status <= 499) {
    // A retryable 4xx (408/409/425) behaves like transient pressure; the rest
    // are deterministic bad requests.
    return RETRYABLE_CLIENT_STATUS.has(status) ? "rate_limit" : "invalid_request";
  }

  // No framed status — lean on phrasing. A bare status-like number (no colon)
  // is also honoured so a terse "429" / "503" message still classifies.
  if (isQuota) return "quota";
  if (/\b401\b|\b403\b|unauthor|forbidden|invalid api key|permission denied/i.test(message)) {
    return "auth";
  }
  if (/\b429\b|rate.?limit|too many requests|tokens? limit|访问限制/i.test(message)) {
    return "rate_limit";
  }
  if (/\b529\b|overloaded|temporarily unavailable|try again|bad gateway/i.test(message)) {
    return "overloaded";
  }
  if (/\b5\d\d\b|server error/i.test(message)) return "server_5xx";
  if (TRANSPORT_PATTERNS.some((re) => re.test(message))) return "transport";
  return "other";
}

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
