// Provider failure taxonomy shared by adapters, fallback, and agent recovery.

export {
  PROVIDER_STATUS_TOKEN,
  RETRYABLE_CLIENT_STATUS,
} from "@codepilot/contracts/provider.js";
export {
  isTransientError,
  isInvalidThinkingSignatureError,
  classifyProviderFailure,
  classifyProviderError,
  isCertificateFailure,
  errorCauseCodes,
  CERTIFICATE_FIX_HINT,
  formatProviderError,
} from "@codepilot/contracts/provider.js";
import { errorCauseCodes } from "@codepilot/contracts/provider.js";

/** Transport failure pools for segmented retry budgets:
 * a machine with no network path to the provider retries on its own generous
 * budget — a router restart or dropped VPN outlasts any general allowance and
 * must not burn it; timeouts cap low because each attempt already waited
 * minutes; everything else is the general transient pool. */
export type TransportFailurePool = "unreachable" | "timeout" | "general";

const UNREACHABLE_TOKEN = /\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN)\b/;
const TIMEOUT_TOKEN = /\bETIMEDOUT\b|timed? ?out|timeout/i;

export function classifyTransportFailure(message: string, error?: unknown): TransportFailurePool {
  const codes = error === undefined ? [] : errorCauseCodes(error);
  const haystack = codes.length > 0 ? `${message} ${codes.join(" ")}` : message;
  if (UNREACHABLE_TOKEN.test(haystack)) return "unreachable";
  if (TIMEOUT_TOKEN.test(haystack)) return "timeout";
  return "general";
}

export type { ProviderFailureKind } from "@codepilot/contracts/provider.js";
