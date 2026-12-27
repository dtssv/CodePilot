// Shared retry helper for provider HTTP calls.
// Retries transient failures (429 rate-limit, 5xx, network errors) with
// exponential backoff, honoring Retry-After when present.

import { classifyTransportFailure, isCertificateFailure } from "./failure.js";

export const DEFAULT_FETCH_MAX_RETRIES = 5;
/** Same segmented budgets as the stream-body layer: unreachable-network
 * failures retry on their own pool without consuming general retries;
 * timeouts cap low because each attempt is already expensive. */
const UNREACHABLE_MAX_RETRIES = 10;
const UNREACHABLE_MAX_DELAY_MS = 30_000;
const TIMEOUT_MAX_RETRIES = 3;

interface RetryOptions {
  maxRetries?: number | undefined;
  baseDelayMs?: number | undefined;
  maxDelayMs?: number | undefined;
  abortOnDelayMs?: number | undefined;
  signal?: AbortSignal | undefined;
  onRetry?: ((attempt: number, delayMs: number, reason: string, maxAttempts: number) => void) | undefined;
  /** Override the global fetch (e.g. an AWS SigV4-signing wrapper). */
  fetch?: typeof fetch | undefined;
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

/** Read an explicit `x-should-retry` directive from a response. `true` retries
 * an ambiguous status; `false` skips a normally-retryable one (e.g. a terminal
 * 429). Returns null when absent/unparseable, leaving the status heuristic in
 * charge. */
export function shouldRetryHeader(res: Response): boolean | null {
  const v = res.headers.get("x-should-retry");
  if (v == null) return null;
  const s = v.trim().toLowerCase();
  if (s === "true") return true;
  if (s === "false") return false;
  return null;
}

/** A best-effort provider rate-limit snapshot parsed from response headers. */
interface ProviderRateLimit {
  requestsRemaining?: number | undefined;
  tokensRemaining?: number | undefined;
  resetsInSeconds?: number | undefined;
}

function numHeader(res: Response, ...names: string[]): number | undefined {
  for (const n of names) {
    const v = res.headers.get(n);
    if (v == null) continue;
    const parsed = Number(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Parse rate-limit headers into a normalized snapshot, or null when absent.
 * Handles Anthropic `anthropic-ratelimit-*`, OpenAI/DeepSeek `x-ratelimit-*`,
 * and plain `retry-after`. Pure + fail-soft: unknown providers yield fewer
 * fields.
 */
export function parseRateLimitHeaders(res: Response): ProviderRateLimit | null {
  const requestsRemaining = numHeader(res, "anthropic-ratelimit-requests-remaining", "x-ratelimit-remaining-requests", "x-ratelimit-remaining");
  const tokensRemaining = numHeader(res, "anthropic-ratelimit-tokens-remaining", "x-ratelimit-remaining-tokens");
  let resetsInSeconds: number | undefined;
  const retryAfter = retryAfterMs(res);
  if (retryAfter != null) resetsInSeconds = Math.round(retryAfter / 1000);
  const snapshot: ProviderRateLimit = {};
  if (requestsRemaining !== undefined) snapshot.requestsRemaining = requestsRemaining;
  if (tokensRemaining !== undefined) snapshot.tokensRemaining = tokensRemaining;
  if (resetsInSeconds !== undefined) snapshot.resetsInSeconds = resetsInSeconds;
  return Object.keys(snapshot).length > 0 ? snapshot : null;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(), ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new DOMException("aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

export function retryAfterMs(res: Response): number | null {
  const h = res.headers.get("retry-after");
  if (!h) return null;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(h);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

/**
 * fetch with retry on transient errors. Returns the (ok or permanently
 * failed) Response. Throws only on abort or non-retryable network failure.
 */
export async function fetchWithRetry(url: string, init: RequestInit, opts: RetryOptions = {}): Promise<Response> {
  const maxRetries = opts.maxRetries ?? DEFAULT_FETCH_MAX_RETRIES;
  const base = opts.baseDelayMs ?? 1000;
  const maxDelay = opts.maxDelayMs ?? 60_000;
  const abortOnDelay = opts.abortOnDelayMs;
  let attempt = 0;
  let unreachableRetries = 0;
  let timeoutRetries = 0;
  for (;;) {
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(url, init);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (isCertificateFailure(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      // Segmented budgets: unreachable failures do not consume the general
      // retry count (a dropped VPN/router restart outlasts it); timeouts cap
      // low since each attempt already waited long.
      const pool = classifyTransportFailure(message, err);
      if (pool === "unreachable") {
        if (unreachableRetries >= UNREACHABLE_MAX_RETRIES) throw err;
        unreachableRetries += 1;
      } else {
        if (pool === "timeout" && timeoutRetries >= TIMEOUT_MAX_RETRIES) throw err;
        if (attempt >= maxRetries) throw err;
        if (pool === "timeout") timeoutRetries += 1;
      }
      const delay =
        pool === "unreachable"
          ? Math.min(UNREACHABLE_MAX_DELAY_MS, 2_000 * 2 ** (unreachableRetries - 1) + Math.random() * 500)
          : Math.min(maxDelay, base * 2 ** attempt + Math.random() * 500);
      if (abortOnDelay !== undefined && pool !== "unreachable" && delay > abortOnDelay) {
        throw new RateLimitAbortedError(
          `aborted after ${attempt} retry attempt(s): next backoff ${Math.round(delay / 1000)}s exceeds the ${Math.round(abortOnDelay / 1000)}s fast-fail threshold. The provider is sustaining heavy rate-limiting — consider switching provider/model or lowering request rate.`,
        );
      }
      if (pool !== "unreachable") attempt++;
      opts.onRetry?.(attempt, delay, message, maxRetries);
      await sleep(delay, opts.signal);
      continue;
    }
    const directive = shouldRetryHeader(res);
    const retryable = directive === null ? RETRYABLE_STATUS.has(res.status) : directive;
    if (res.ok || !retryable || attempt >= maxRetries) {
      return res;
    }
    const ra = retryAfterMs(res);
    const delay = Math.min(maxDelay, ra ?? base * 2 ** attempt + Math.random() * 500);
    if (abortOnDelay !== undefined && delay > abortOnDelay) {
      return res;
    }
    attempt++;
    opts.onRetry?.(attempt, delay, `HTTP ${res.status}`, maxRetries);
    await sleep(delay, opts.signal);
  }
}

/**
 * Thrown when the next backoff would exceed `abortOnDelayMs` (sustained rate-
 * limiting). Providers catch this in-stream and yield it as a recoverable error
 * so the agent loop stops cleanly and the host can prompt to switch provider.
 */
export class RateLimitAbortedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitAbortedError";
  }
}
