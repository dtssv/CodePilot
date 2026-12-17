// Host permission answers are a trust boundary: the closed resolution contract
// is enforced beside the wire contract so a malformed or hostile answer can
// never widen into execution or a sandbox expansion. Anything outside the
// contract denies and carries the offending answer back as evidence.

import type { PermissionDecision } from "./permissions.js";

interface PermissionAnswer {
  decision: PermissionDecision;
  abortTurn: boolean;
  feedback?: string;
  /** Present iff the answer fell outside the resolution contract: the offending
   * value, for operator-facing evidence. `decision` is "deny" whenever set. */
  invalid?: unknown;
}

const VALID_DECISIONS: ReadonlySet<string> = new Set([
  "allow",
  "deny",
  "always",
  "always-project",
]);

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
    const decision = (resolution as { decision?: unknown }).decision;
    if (decision === "abort") return { decision: "deny", abortTurn: true };
    if (decision === "deny") {
      const feedback = (resolution as { feedback?: unknown }).feedback;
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
