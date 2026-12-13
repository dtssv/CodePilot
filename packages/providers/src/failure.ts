// Provider failure taxonomy shared by adapters, fallback, and agent recovery.

export const PROVIDER_STATUS_TOKEN = /(?:^|\s)(\d{3}):/;
export const RETRYABLE_CLIENT_STATUS = new Set([408, 409, 425, 429]);

const TRANSIENT_PATTERNS: RegExp[] = [
  /network|fetch failed|socket|terminated|aborted by peer|other side closed/i,
  /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|UND_ERR/,
  /timed? ?out|timeout|aborted|aborterror/i,
  /overloaded|temporarily unavailable|try again|server error|bad gateway/i,
  /rate.?limit|too many requests|tokens? limit|访问限制|sustaining heavy rate-limiting/i,
  /\b429\b|\b5\d\d\b/,
  /stream (ended|closed)|unexpected end|stream read failed|stream truncated|stream stalled/i,
];

/** Transport failure pools for segmented retry budgets (opencode-style):
 * a machine with no network path to the provider retries on its own generous
 * budget — a router restart or dropped VPN outlasts any general allowance and
 * must not burn it; timeouts cap low because each attempt already waited
 * minutes; everything else is the general transient pool. */
export type TransportFailurePool = "unreachable" | "timeout" | "general";

const UNREACHABLE_TOKEN = /\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN)\b/;
const TIMEOUT_TOKEN = /\bETIMEDOUT\b|timed? ?out|timeout/i;

export function classifyTransportFailure(message: string): TransportFailurePool {
  if (UNREACHABLE_TOKEN.test(message)) return "unreachable";
  if (TIMEOUT_TOKEN.test(message)) return "timeout";
  return "general";
}

export function isTransientError(message: string): boolean {
  const m = PROVIDER_STATUS_TOKEN.exec(message);
  if (m) {
    const status = Number(m[1]);
    if (status >= 400 && status <= 499 && !RETRYABLE_CLIENT_STATUS.has(status)) {
      return false;
    }
  }
  return TRANSIENT_PATTERNS.some((re) => re.test(message));
}

export type { ProviderFailureKind } from "@codepilot/contracts/provider.js";
import type { ProviderFailureKind } from "@codepilot/contracts/provider.js";

const INVALID_THINKING_SIGNATURE =
  /invalid signature in (?:a )?thinking block|thinking block[^.]*bound to a different conversation/i;

export function isInvalidThinkingSignatureError(message: string): boolean {
  return INVALID_THINKING_SIGNATURE.test(message);
}

const PAYLOAD_PATTERNS: RegExp[] = [
  /payload too large|request entity too large|request too large|body too large/i,
  /maximum (?:request|payload|body) size|exceeds the maximum size/i,
];

const CONTENT_POLICY_PATTERNS: RegExp[] = [
  /content[ _-]?policy\b/i,
  /content[ _-]?filter(?:ing)?\b/i,
  /moderation(?:[_-]?blocked)?\b/i,
  /prohibited[_-]?content\b/i,
  /usage policy/i,
  /cyber[_-]?policy\b/i,
  /sensitive content/i,
];

const CONTEXT_PATTERNS: RegExp[] = [
  /context[_ ]length|maximum context|too (?:long|many tokens)/i,
  /exceeds? the (?:model'?s )?(?:maximum )?context|prompt is too long/i,
  /reduce the length|input length|context window (?:exceeded|too)/i,
];

export function classifyProviderFailure(message: string): ProviderFailureKind {
  const statusMatch = PROVIDER_STATUS_TOKEN.exec(message);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  const hasContext = CONTEXT_PATTERNS.some((re) => re.test(message));
  const hasPayload = PAYLOAD_PATTERNS.some((re) => re.test(message));
  const hasContentPolicy = CONTENT_POLICY_PATTERNS.some((re) => re.test(message));

  if (INVALID_THINKING_SIGNATURE.test(message)) return "invalid_reasoning";
  if (hasContentPolicy) return "content_policy";
  if (status === 413) {
    return hasContext ? "context_overflow" : "payload_too_large";
  }
  if (hasContext) return "context_overflow";
  if (hasPayload) return "payload_too_large";
  if (isTransientError(message)) return "transient";
  return "fatal";
}
