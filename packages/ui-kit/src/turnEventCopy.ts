/**
 * User-language copy for turn-lifecycle rows (provider attempts, retries).
 * The attempt/retry events carry machine classifiers — failureKind enums,
 * finishReason tokens, transport error strings — which are diagnostics for
 * logs, not prose for people. This module is the single boundary where those
 * classifiers become sentences; clients render, they never rephrase.
 *
 * Copy returns { template, params } rather than a finished string: the
 * template is the translation key (English-canonical, `{placeholder}`
 * interpolation), so a localizing client translates the template before
 * formatting and a verbatim client formats it directly — both render the
 * same facts either way. `formatCopy` performs the interpolation.
 *
 * Clause composition with " — " is deliberate: each side is a full clause,
 * never a half-sentence fragment, so translations can recompose the same
 * structure without fighting word order.
 */

import type { Event } from "@codepilot/contracts/events.js";

export interface CopyTemplate {
  template: string;
  params?: Record<string, string | number> | undefined;
}

/** Interpolate `{placeholder}` markers — the one interpolation pattern every
 * user-visible string converges on. Unknown params are left in place so a
 * missing value is visible in development instead of silently blank. */
export function formatCopy(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (raw, key: string) => (params[key] !== undefined ? String(params[key]) : raw));
}

type AttemptEvent = Extract<Event, { type: "attempt" }>;

/** The cause clause for an attempt failure, in user terms. Internal tokens
 * (`finish=length`, `payload_too_large`, `sealed`, `shrink`) never survive
 * this boundary — they stay meaningful in logs, not in the transcript. */
function attemptCauseClause(a: AttemptEvent): string {
  if (a.finishReason === "length") return "Reply hit the length limit";
  switch (a.failureKind) {
    case "payload_too_large":
      return "The request was too large";
    case "media_limit":
      return "The request carried too many media attachments";
    case "context_overflow":
      return "The conversation is too large for the model";
    case "invalid_reasoning":
      return "The reply was malformed";
    case "content_policy":
      return "The reply was blocked by a content policy";
    case "transient":
      return "Connection dropped";
    case "fatal":
      return "The provider failed";
    default:
      return "The request failed";
  }
}

/** One sentence for a provider-attempt row. Outcome picks the frame, the
 * failure classifier picks the cause clause, and the counters collapse into
 * the one fact the user cares about: finished work survives the retry. */
export function attemptRowCopy(a: AttemptEvent): CopyTemplate {
  const cause = attemptCauseClause(a);
  const kept = (a.sealedToolCalls ?? 0) > 0;
  switch (a.outcome) {
    case "retry":
      if (a.shrinkStep) {
        return kept
          ? {
              template: `${cause} — retrying with a smaller request; completed work is kept`,
            }
          : { template: `${cause} — retrying with a smaller request` };
      }
      return kept ? { template: `${cause} — retrying; completed work is kept` } : { template: `${cause} — retrying` };
    case "sealed":
      // A tool had already started when the attempt died, so its results are
      // kept and the turn continues around them — the reassurance is the copy.
      return { template: `${cause} — continuing; completed work is kept` };
    case "aborted":
      return { template: `Stopped — completed work is kept` };
    case "error":
      return { template: cause };
  }
}

/** Classify a raw transport/provider error string into a user-term cause.
 * Matches the phrasings adapters actually emit (SSE truncation, HTTP status
 * framing, socket errors); anything unrecognized degrades to no-cause rather
 * than leaking transport jargon into the transcript. */
function retryCauseClause(reason: string): string | null {
  const r = reason.trim();
  if (!r) return null;
  if (/\b429\b|rate.?limit|too many requests|overloaded|\b529\b|tokens?\s*limit|tpm/i.test(r)) {
    return "Hit the rate limit";
  }
  if (/stream (died|ended|reset|truncated)|no message_stop|before any terminal/i.test(r)) {
    return "Connection dropped";
  }
  if (/timed?\s*out|timeout|ETIMEDOUT|deadline/i.test(r)) return "Connection timed out";
  if (/ECONNRESET|ECONNREFUSED|ECONNABORTED|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|network|DNS/i.test(r)) {
    return "Connection dropped";
  }
  if (/\b5\d\d\b|server error|internal error|bad gateway|service unavailable/i.test(r)) {
    return "Server error";
  }
  return null;
}

/** One sentence for a retry-backoff row: `Connection dropped — retrying in
 * 2s (1 of 3)`. When the transport reason classifies into user terms the
 * cause clause leads; when it doesn't, the row just says what is happening. */
export function retryRowCopy(input: { attempt: number; maxAttempts: number; delayMs: number; reason: string }): CopyTemplate {
  const cause = retryCauseClause(input.reason);
  const waitS = Math.max(1, Math.round(input.delayMs / 1000));
  const params = { n: input.attempt, max: input.maxAttempts, s: waitS };
  if (input.delayMs > 0) {
    return cause ? { template: `${cause} — retrying in {s}s ({n} of {max})`, params } : { template: `Retrying in {s}s ({n} of {max})`, params };
  }
  return cause ? { template: `${cause} — retrying ({n} of {max})`, params } : { template: `Retrying ({n} of {max})`, params };
}
