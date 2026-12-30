/** The single source of truth for supported provider names. The type below is
 * derived from it, and both the config zod enum (`config.ts`) and the
 * protocol's advertised `capabilities.providers` (`server.ts`) consume this
 * same array so the three can never drift apart. */
export const PROVIDER_NAMES = ["anthropic", "openai", "copilot", "gemini", "azure", "bedrock"] as const;

export type ProviderName = (typeof PROVIDER_NAMES)[number];

/** A backup provider tried when the primary fails transiently. */
export interface ProviderFallbackConfig {
  provider: ProviderName;
  baseURL?: string | undefined;
  apiKey?: string | undefined;
  model?: string | undefined;
}

/** Failure class for a single provider attempt: size rejections are recoverable
 * by shrinking, transient ones by retrying, fatal ones end the turn. Defined in
 * the types leaf because events and blocks reference it; the classifier
 * implementation lives in providers. */
export type ProviderFailureKind =
  | "payload_too_large"
  | "media_limit"
  | "context_overflow"
  | "invalid_reasoning"
  | "content_policy"
  | "transient"
  | "fatal";

export type MediaLimitKind = "image" | "pdf" | "video" | "audio";

export interface MediaCountLimitInfo {
  kinds: MediaLimitKind[];
  max?: number | undefined;
}

export interface MediaWindow {
  trigger: number;
  target: number;
}

export interface MediaCounts {
  image: number;
  pdf: number;
  video: number;
  audio: number;
}

/** Learned/override media bounds carried into request construction. Counts
 * bound each modality; totalBytes bounds all inline media together. */
export interface MediaBounds {
  counts?: Partial<Record<MediaLimitKind, MediaWindow>> | undefined;
  totalBytes?: MediaWindow | undefined;
}

const MEDIA_KIND_PATTERNS: ReadonlyArray<readonly [MediaLimitKind, RegExp]> = [
  ["pdf", /\bpdfs?\b|\bdocuments?\b|\btoo_many_pdfs\b/i],
  ["video", /\bvideos?\b|\btoo_many_videos\b/i],
  ["audio", /\baudios?\b|\btoo_many_audios\b/i],
  ["image", /\bimages?\b|\btoo_many_images\b|\bimage blocks?\b/i],
];

const MEDIA_COUNT_PATTERNS: readonly RegExp[] = [
  /\bmax(?:imum)?(?:\s+allowed)?(?:\s+(?:number\s+of\s+)?(?:images?|pdfs?|documents?|videos?|audios?))?(?:\s+for\s+model\s+\S+)?(?:\s+(?:of|is))?(?:\s*:\s*|\s*\(\s*|\s+)(\d+)\b/i,
  /\bat most (\d+) (?:new )?(?:image|pdf|document|video|audio)(?:s|\(s\))?\b/i,
  /\b(?:\d+|images?|pdfs?|documents?|pages?|videos?|audios?)\s*>\s*(\d+)\b/i,
  /\blimit\s*(?:of\s+|\(\s*)(\d+)\b/i,
  /\bmay include (one|\d+) (?:images?|pdfs?|documents?|videos?|audios?)\b/i,
];

/** Parse a provider error that rejects the request for carrying too many media
 * attachments of one or more kinds. Returns undefined when the message is not
 * a media-count limit error. */
export function parseMediaCountLimit(message: string): MediaCountLimitInfo | undefined {
  const kinds = MEDIA_KIND_PATTERNS.filter(([, pattern]) => pattern.test(message)).map(([kind]) => kind);
  const perTurn = /\bper (?:turn|message|request)\b/i.test(message);
  const hasMedia = kinds.length > 0 || /\b(?:media|attachments?)\b/i.test(message);
  if (!hasMedia) return undefined;
  const raw = MEDIA_COUNT_PATTERNS.map((pattern) => pattern.exec(message)?.[1]).find((value) => value !== undefined);
  if (raw === undefined && !perTurn) return undefined;
  const max = raw === undefined ? undefined : raw.toLowerCase() === "one" ? 1 : Number.parseInt(raw, 10);
  if (max !== undefined && (!Number.isFinite(max) || max < 0)) return undefined;
  return {
    kinds: kinds.length > 0 ? kinds : ["image", "pdf", "video", "audio"],
    ...(max !== undefined ? { max } : {}),
  };
}

/** Framed HTTP status as adapters embed it in error messages: a bare
 * three-digit status followed by a colon, at the start or after whitespace.
 * The framed status is authoritative over phrasing when both are present. */
export const PROVIDER_STATUS_TOKEN = /(?:^|\s)(\d{3}):/;

/** Client statuses that behave like transient pressure rather than
 * deterministic bad requests. */
export const RETRYABLE_CLIENT_STATUS = new Set([408, 409, 425, 429]);

/** Failure class for provider failover: distinguishes errors worth trying on
 * another provider (rate_limit, overloaded, server_5xx, transport) from those
 * that fail identically everywhere (auth, invalid_request) and from quota.
 * Lives in the types leaf because rendering layers classify user-facing
 * errors through the same vocabulary but cannot depend on provider
 * machinery. */
export type ProviderFailoverKind = "auth" | "invalid_request" | "quota" | "rate_limit" | "overloaded" | "server_5xx" | "transport" | "other";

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

/** Classify a provider failure for failover routing and user-facing recovery
 * guidance. Framed HTTP status is authoritative; quota phrasings win over a
 * bare 429; status-less messages fall back to pattern families; unrecognised
 * ones land on "other". */
export function classifyFailover(message: string): ProviderFailoverKind {
  const statusMatch = PROVIDER_STATUS_TOKEN.exec(message);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  const isQuota = QUOTA_PATTERNS.some((re) => re.test(message));

  if (status === 401 || status === 403) return "auth";
  if (status === 429) return isQuota ? "quota" : "rate_limit";
  if (status === 529) return "overloaded";
  if (status !== null && status >= 500 && status <= 599) return "server_5xx";
  if (status !== null && status >= 400 && status <= 499) {
    return RETRYABLE_CLIENT_STATUS.has(status) ? "rate_limit" : "invalid_request";
  }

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

const TRANSIENT_PATTERNS: RegExp[] = [
  /network|fetch failed|socket|terminated|aborted by peer|other side closed/i,
  /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|UND_ERR/,
  /timed? ?out|timeout|aborted|aborterror/i,
  /overloaded|temporarily unavailable|try again|server error|bad gateway/i,
  /rate.?limit|too many requests|tokens? limit|访问限制|sustaining heavy rate-limiting/i,
  /\b429\b|\b5\d\d\b/,
  /stream (ended|closed)|unexpected end|stream read failed|stream truncated|stream stalled/i,
];

/** Whether a provider error message describes transient pressure worth
 * retrying. A framed non-retryable 4xx is never transient, no matter what
 * else the message says. */
export function isTransientError(message: string): boolean {
  const m = PROVIDER_STATUS_TOKEN.exec(message);
  if (m) {
    const status = Number(m[1]);
    if (status >= 400 && status <= 499 && !RETRYABLE_CLIENT_STATUS.has(status)) {
      return false;
    }
  }
  if (isCertificateFailure(message)) return false;
  return TRANSIENT_PATTERNS.some((re) => re.test(message));
}

const INVALID_THINKING_SIGNATURE = /invalid signature in (?:a )?thinking block|thinking block[^.]*bound to a different conversation/i;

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

/** OpenSSL / Node TLS codes that mean the peer certificate cannot be trusted.
 * Retrying the same handshake cannot succeed; the user has to fix the clock,
 * proxy CA, or trust store. */
export const CERTIFICATE_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_SIGNATURE_FAILURE",
  "CERT_UNTRUSTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "HOSTNAME_MISMATCH",
]);

export const CERTIFICATE_FIX_HINT = "TLS certificate verification failed — check the system clock, intercepting proxy CA, or NODE_EXTRA_CA_CERTS, then retry.";

/** Walk `cause` and collect Node errno / OpenSSL codes. Fetch failures hide
 * the real code on `cause` while `message` is only "fetch failed". */
export function errorCauseCodes(error: unknown): string[] {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown | undefined }).code;
    if (typeof code === "string" && code.length > 0) codes.push(code);
    current = (current as { cause?: unknown | undefined }).cause;
  }
  return codes;
}

export function isCertificateFailure(error: unknown): boolean {
  if (errorCauseCodes(error).some((code) => CERTIFICATE_ERROR_CODES.has(code))) return true;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return (
    [...CERTIFICATE_ERROR_CODES].some((code) => message.includes(code)) ||
    /unable to verify the first certificate|certificate has expired|self[- ]signed certificate/i.test(message)
  );
}

/** Render a thrown provider/transport error so classifiers can see `cause.code`.
 * Fetch wrappers often stringify to only "fetch failed"; the OpenSSL code lives
 * on the cause chain. */
export function formatProviderError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const codes = errorCauseCodes(error).filter((code) => !message.includes(code));
  return codes.length > 0 ? `${message} ${codes.join(" ")}` : message;
}

/** Classify a provider error into the wire failure taxonomy. Lives beside
 * {@link ProviderFailureKind} so rendering layers that cannot depend on
 * provider machinery still classify through the same vocabulary the engine
 * uses — framed status is authoritative, phrasing families fill the gaps. */
export function classifyProviderFailure(message: string): ProviderFailureKind {
  if (isCertificateFailure(message)) return "fatal";
  const statusMatch = PROVIDER_STATUS_TOKEN.exec(message);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  const hasContext = CONTEXT_PATTERNS.some((re) => re.test(message));
  const hasPayload = PAYLOAD_PATTERNS.some((re) => re.test(message));
  const hasContentPolicy = CONTENT_POLICY_PATTERNS.some((re) => re.test(message));

  if (INVALID_THINKING_SIGNATURE.test(message)) return "invalid_reasoning";
  if (hasContentPolicy) return "content_policy";
  if (parseMediaCountLimit(message)) return "media_limit";
  if (status === 413) {
    return hasContext ? "context_overflow" : "payload_too_large";
  }
  if (hasContext) return "context_overflow";
  if (hasPayload) return "payload_too_large";
  if (isTransientError(message)) return "transient";
  return "fatal";
}

/** Classify a thrown transport/provider error, reading `cause.code` when the
 * message is only the generic fetch wrapper. */
export function classifyProviderError(error: unknown): ProviderFailureKind {
  if (isCertificateFailure(error)) return "fatal";
  const codes = errorCauseCodes(error);
  if (codes.some((code) => /^(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR)/.test(code))) {
    return "transient";
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  const coded = codes.length > 0 ? `${message} ${codes.join(" ")}` : message;
  return classifyProviderFailure(coded);
}

/** Provider rejected the optional `context_management` request field, meaning
 * the gateway speaks Responses without the trigger-compaction mechanism. */
export function isUnsupportedContextManagementError(message: string): boolean {
  if (!/context[_ ]management/i.test(message)) return /\bcompact(?:ion)?\b.*\b(?:unsupported|not supported|unknown parameter|unrecognized)/i.test(message);
  return /\b(?:unsupported|not supported|unknown|unrecognized|invalid)\b.*(?:parameter|field|argument)|context[_ ]management.*\b(?:unsupported|not supported|unknown|unrecognized|invalid)\b|\b(?:400|422)\b/i.test(
    message,
  );
}

/** Explicit `/responses/compact` endpoint is absent or unsupported on this
 * gateway. Kept narrow: a generic 400 validation error should still surface
 * so real request bugs are not silently hidden as a missing endpoint. */
export function isUnsupportedNativeCompactionEndpointError(message: string): boolean {
  if (/\b(?:404|405|501)\b/.test(message)) return true;
  if (/invalid url|unknown (?:url|path|endpoint)|route (?:not found|does not exist)|no such endpoint/i.test(message)) return true;
  return /\b(?:compact|compaction)\b.*\b(?:endpoint|route|api|operation)?\s*(?:not supported|unsupported|not found|does not exist)\b/i.test(message);
}
