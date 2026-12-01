// Body-level retry for streaming requests.
//
// `fetchWithRetry` (retry.ts) only retries until response headers arrive; a
// stream that dies mid-body used to surface as a clean EOF. Adapters throw
// transient transport failures (StreamReadError / StreamTruncatedError from
// sse.ts) instead of swallowing them, and this wrapper re-issues the request.
// Retrying is only safe before the first event was yielded: once the consumer
// saw a delta, a re-issue would duplicate it, so the error is surfaced for the
// agent's own partial-output recovery instead.

import { RateLimitAbortedError, retryAfterMs } from "./retry.js";
import type { StreamEvent } from "./types.js";

/** Total attempts (including the first) before a dead-body stream gives up. */
export const DEFAULT_STREAM_BODY_ATTEMPTS = 5;

export interface StreamBodyRetryOptions {
  /** Provider label for HTTP-status error events (e.g. "OpenAI"). */
  label: string;
  /** Transient classifier for thrown stream errors (agent/transientError). */
  isTransient: (message: string) => boolean;
  /** Abort signal: a caller-initiated abort stops without retrying. */
  signal?: AbortSignal;
  /** Total attempts including the first (default 5, matching codex). */
  maxAttempts?: number;
  /** Body-retry notification with the same shape as fetchWithRetry's. */
  onRetry?: (attempt: number, delayMs: number, reason: string, maxAttempts: number) => void;
}

export async function* streamWithBodyRetry(
  fetchOnce: () => Promise<Response>,
  consume: (res: Response) => AsyncIterable<StreamEvent>,
  opts: StreamBodyRetryOptions,
): AsyncIterable<StreamEvent> {
  const maxAttempts = opts.maxAttempts ?? DEFAULT_STREAM_BODY_ATTEMPTS;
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
      const message = err instanceof Error ? err.message : String(err);
      if (!produced && !opts.signal?.aborted && attempt < maxAttempts && opts.isTransient(message)) {
        const delayMs = Math.min(4_000, 500 * 2 ** (attempt - 1));
        opts.onRetry?.(attempt, delayMs, message, maxAttempts);
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, delayMs);
          opts.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            resolve();
          }, { once: true });
        });
        if (opts.signal?.aborted) return;
        continue;
      }
      yield { kind: "error", message };
      return;
    }
  }
}
