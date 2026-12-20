// Provider failure taxonomy shared by adapters, fallback, and agent recovery.

export { PROVIDER_STATUS_TOKEN, RETRYABLE_CLIENT_STATUS } from "@codepilot/contracts/provider.js";
import { PROVIDER_STATUS_TOKEN, RETRYABLE_CLIENT_STATUS } from "@codepilot/contracts/provider.js";
export { isTransientError, isInvalidThinkingSignatureError, classifyProviderFailure } from "@codepilot/contracts/provider.js";
import { isTransientError } from "@codepilot/contracts/provider.js";

/** Transport failure pools for segmented retry budgets:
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

export type { ProviderFailureKind } from "@codepilot/contracts/provider.js";
import type { ProviderFailureKind } from "@codepilot/contracts/provider.js";
