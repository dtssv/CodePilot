// Host permission answers are a trust boundary: the closed resolution contract
// is enforced beside the wire contract so a malformed or hostile answer can
// never widen into execution or a sandbox expansion. Anything outside the
// contract denies and carries the offending answer back as evidence.

import type { PermissionDecision } from "./permissions.js";

interface PermissionAnswer {
  decision: PermissionDecision;
  abortTurn: boolean;
  feedback?: string | undefined;
  /** Present iff the answer fell outside the resolution contract: the offending
   * value, for operator-facing evidence. `decision` is "deny" whenever set. */
  invalid?: unknown | undefined;
}

const VALID_DECISIONS: ReadonlySet<string> = new Set(["allow", "deny", "always", "always-project", "always-user"]);

/** True when the host chose an Always grant (session, project, or global). */
export function isAlwaysGrant(decision: PermissionDecision): decision is "always" | "always-project" | "always-user" {
  return decision === "always" || decision === "always-project" || decision === "always-user";
}

/** Durable config scope an Always grant writes, or undefined for session-only. */
export function alwaysPersistScope(decision: PermissionDecision): "repo" | "user" | undefined {
  if (decision === "always-project") return "repo";
  if (decision === "always-user") return "user";
  return undefined;
}

/** Audit scope recorded for an Always grant. */
export function alwaysAuditScope(decision: "always" | "always-project" | "always-user"): "session" | "project" | "user" {
  if (decision === "always-project") return "project";
  if (decision === "always-user") return "user";
  return "session";
}

/** One-line list of valid host resolutions, for invalid-answer notices. */
export const VALID_PERMISSION_RESOLUTIONS = `"allow", "deny", "always", "always-project", "always-user", { decision: "deny", feedback }, or { decision: "abort" }`;

/** Coerce a host permission answer into the closed contract: valid answers
 * pass through untouched, everything else becomes a deny with `invalid` set. */
export function normalizePermissionResolution(resolution: unknown): PermissionAnswer {
  if (typeof resolution === "string") {
    if (VALID_DECISIONS.has(resolution)) {
      return { decision: resolution as PermissionDecision, abortTurn: false };
    }
    return { decision: "deny", abortTurn: false, invalid: resolution };
  }
  if (resolution !== null && typeof resolution === "object") {
    const decision = (resolution as { decision?: unknown | undefined }).decision;
    if (decision === "abort") return { decision: "deny", abortTurn: true };
    if (decision === "deny") {
      const feedback = (resolution as { feedback?: unknown | undefined }).feedback;
      return {
        decision: "deny",
        abortTurn: false,
        ...(typeof feedback === "string" ? { feedback } : {}),
      };
    }
    return { decision: "deny", abortTurn: false, invalid: resolution };
  }
  return { decision: "deny", abortTurn: false, invalid: resolution };
}

/** Bounded one-line rendering of an offending answer for transcript evidence. */
export function describeInvalidResolution(invalid: unknown): string {
  let rendered: string;
  try {
    rendered = JSON.stringify(invalid) ?? String(invalid);
  } catch {
    rendered = String(invalid);
  }
  return rendered.length > 200 ? `${rendered.slice(0, 200)}…` : rendered;
}
