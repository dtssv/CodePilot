/**
 * Error recovery guidance, computed server-side and attached to error events
 * so every client — including thin clients that cannot share a TypeScript
 * rendering kit — shows the same verbatim next step. Classification rides the
 * shared provider-failure classifier in this package: framed HTTP status is
 * authoritative there, so the guidance tracks what the failure actually is
 * rather than pattern-matching prose. One canonical phrasing per class.
 *
 * Errors that already embed their own guidance (engine-composed messages
 * like the maxTurns/budget explanations) return null — double guidance is
 * noise, and their embedded copy is already the next step.
 */

import { CERTIFICATE_FIX_HINT, classifyFailover, classifyProviderFailure, isCertificateFailure } from "./provider.js";

/** Engine-composed errors that carry their own next step end in an imperative
 * addressed at the user; detect that shape conservatively. */
function embedsOwnGuidance(message: string): boolean {
  return /send another message|raise\/?remove|raise the budget|raise\/disable/i.test(message);
}

/** Canonical next-step guidance for the failure the message represents, or
 * null when the message already carries its own. */
export function errorRecoveryCopy(message: string): string | null {
  if (embedsOwnGuidance(message)) return null;
  if (isCertificateFailure(message)) return CERTIFICATE_FIX_HINT;
  // The engine failure taxonomy wins where it is specific: context overflow,
  // oversized payloads, and policy blocks all read as generic bad requests in
  // failover terms, but their recovery is distinct and the user can act on it.
  switch (classifyProviderFailure(message)) {
    case "context_overflow":
      return "The conversation is too large for the model — /compact to shrink it, or start a new session.";
    case "payload_too_large":
      return "The request was too large — reduce the input (fewer or smaller files), then retry.";
    case "media_limit":
      return "The request carried too many media attachments — older images/PDFs are trimmed automatically on retry, or attach fewer.";
    case "content_policy":
      return "The provider's usage policy blocked this request — rephrase or change what you are asking for.";
    case "invalid_reasoning":
      return "The provider rejected the conversation's reasoning blocks — starting a new session is the reliable fix.";
  }
  switch (classifyFailover(message)) {
    case "auth":
      return "Authentication failed — check your API key or log in again (/connect), then retry.";
    case "quota":
      return "Account quota is exhausted — top up the plan or switch to another provider; waiting does not help.";
    case "rate_limit":
      return "Rate limited — wait a moment and retry, or switch to another provider.";
    case "overloaded":
    case "server_5xx":
      return "The provider is having trouble — retry in a moment; the request itself was fine.";
    case "transport":
      return "Network connection failed — check your internet connection, then retry.";
    case "invalid_request":
      return "The provider rejected the request as malformed — retrying as-is will fail the same way; starting a new session may help.";
    default:
      return "Retry with /retry, or send another message to continue.";
  }
}

/** Attach the recovery hint to an error event. The hint is a pure function
 * of the message, so one wrapping rule serves every emission site uniformly
 * whatever shape the message is built in; messages that already embed their
 * own next step carry no redundant field. */
export function withRecoveryHint<T extends { type: "error"; message: string }>(event: T): T {
  const hint = errorRecoveryCopy(event.message);
  return hint === null ? event : { ...event, recoveryHint: hint };
}
