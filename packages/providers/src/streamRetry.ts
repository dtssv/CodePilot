// Body-level retry for streaming requests. `fetchWithRetry` only retries
// until response headers arrive; adapters throw transient transport failures
// (StreamReadError / StreamTruncatedError from sse.ts) mid-body, and this
// wrapper re-issues the request. Retrying is only safe before the first event
// was yielded: once the consumer saw a delta, a re-issue would duplicate it,
// so the error is surfaced for the agent's partial-output recovery instead.

import { CERTIFICATE_FIX_HINT, classifyTransportFailure, formatProviderError, isCertificateFailure } from "./failure.js";
import { RateLimitAbortedError, retryAfterMs } from "./retry.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

/** Total attempts (including the first) before a dead-body stream gives up. */
const DEFAULT_STREAM_BODY_ATTEMPTS = 5;
/** Unreachable-network retries (ENOTFOUND/ENETUNREACH/…) get their own budget
 * and do NOT consume general attempts: a router restart or dropped VPN
 * outlasts any general allowance, and burning it on a dead link leaves
 * nothing for the stream kills that follow reconnection. */
const UNREACHABLE_MAX_RETRIES = 10;
const UNREACHABLE_MAX_DELAY_MS = 30_000;
/** Timeout failures cap low: each attempt already waited minutes before
 * failing, so the general allowance would let a dead provider stall a turn
 * for most of an hour. */
const TIMEOUT_MAX_RETRIES = 3;

interface StreamBodyRetryOptions {
  /** Provider label for HTTP-status error events (e.g. "OpenAI"). */
  label: string;
  /** Transient classifier for thrown stream errors (providers/transientError). */
  isTransient: (message: string) => boolean;
  /** Abort signal: a caller-initiated abort stops without retrying. */
  signal?: AbortSignal | undefined;
  /** Total attempts including the first (default 5). */
  maxAttempts?: number | undefined;
  /** Unreachable-network retry allowance (default 10); spends its own pool. */
  unreachableMaxRetries?: number | undefined;
  /** Timeout-classified retry allowance (default 3); spends the general pool. */
  timeoutMaxRetries?: number | undefined;
  /** Body-retry notification with the same shape as fetchWithRetry's. */
  onRetry?: ((attempt: number, delayMs: number, reason: string, maxAttempts: number) => void) | undefined;
}

/** Map a model-resolved retry budget onto the segmented stream-retry knobs.
 * Single-sourced so every adapter threads the capability identically. */
export function retryBudgetStreamOpts(
  budget: import("@codepilot/contracts/modelCapabilities.js").ModelRetryBudget | undefined,
): Pick<StreamBodyRetryOptions, "maxAttempts" | "unreachableMaxRetries" | "timeoutMaxRetries"> {
  if (!budget) return {};
  return {
    ...(budget.streamAttempts !== undefined ? { maxAttempts: budget.streamAttempts } : {}),
    ...(budget.unreachableRetries !== undefined ? { unreachableMaxRetries: budget.unreachableRetries } : {}),
    ...(budget.timeoutRetries !== undefined ? { timeoutMaxRetries: budget.timeoutRetries } : {}),
  };
}

export async function* streamWithBodyRetry(
  fetchOnce: () => Promise<Response>,
  consume: (res: Response) => AsyncIterable<StreamEvent>,
  opts: StreamBodyRetryOptions,
): AsyncIterable<StreamEvent> {
  const maxAttempts = opts.maxAttempts ?? DEFAULT_STREAM_BODY_ATTEMPTS;
  const unreachableMaxRetries = opts.unreachableMaxRetries ?? UNREACHABLE_MAX_RETRIES;
  const timeoutMaxRetries = opts.timeoutMaxRetries ?? TIMEOUT_MAX_RETRIES;
  let unreachableRetries = 0;
  let timeoutRetries = 0;
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetchOnce();
    } catch (err) {
      // Sustained rate-limiting: fetchWithRetry aborted rather than block for
      // a long backoff. Surface as a recoverable error so the agent stops and
      // the host can prompt the user to switch provider/model.
      if (err instanceof RateLimitAbortedError) {
        yield { kind: "error", message: err.message };
        return;
      }
      throw err;
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      const serverRetryAfterMs = retryAfterMs(res) ?? undefined;
      yield {
        kind: "error",
        message: `${opts.label} ${res.status}: ${text.slice(0, 500)}`,
        ...(serverRetryAfterMs !== undefined ? { retryAfterMs: serverRetryAfterMs } : {}),
      };
      return;
    }
    let produced = false;
    try {
      for await (const ev of consume(res)) {
        produced = true;
        yield ev;
      }
      return;
    } catch (err) {
      const message = formatProviderError(err);
      if (isCertificateFailure(err)) {
        yield {
          kind: "error",
          message: `${message}. ${CERTIFICATE_FIX_HINT}`,
          failureKind: "fatal",
        };
        return;
      }
      if (!produced && !opts.signal?.aborted && opts.isTransient(message)) {
        // Segmented budgets: unreachable retries spend only
        // their own pool — the general attempt counter is decremented back so
        // a dead link cannot burn the allowance needed for stream kills after
        // reconnection; timeout retries spend the general pool but cap low.
        const pool = classifyTransportFailure(message, err);
        let retry = false;
        let delayMs = 0;
        if (pool === "unreachable") {
          unreachableRetries += 1;
          retry = unreachableRetries <= unreachableMaxRetries;
          delayMs = Math.min(UNREACHABLE_MAX_DELAY_MS, 2_000 * 2 ** (unreachableRetries - 1) + Math.random() * 500);
        } else if (pool === "timeout") {
          timeoutRetries += 1;
          retry = timeoutRetries <= timeoutMaxRetries && attempt < maxAttempts;
          delayMs = Math.min(4_000, 500 * 2 ** (attempt - 1));
        } else {
          retry = attempt < maxAttempts;
          delayMs = Math.min(4_000, 500 * 2 ** (attempt - 1));
        }
        if (retry) {
          opts.onRetry?.(attempt, delayMs, message, maxAttempts);
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, delayMs);
            opts.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          if (opts.signal?.aborted) return;
          if (pool === "unreachable") attempt--;
          continue;
        }
      }
      yield { kind: "error", message };
      return;
    }
  }
}
