// A tool's own say about its input, which can only tighten the verdict.

import type { PolicyDecisionDetailed } from "@codepilot/contracts/permissions.js";
import type { ToolPermissionRefinement } from "@codepilot/contracts/toolDescriptor.js";
import type { PolicyDecisionInput } from "./request.js";

/** Invoke the tool-authored semantic refinement defensively. A throwing or
 * malformed hook has failed to prove the input's semantics, so it becomes a
 * hard ask rather than disappearing into an allow. */
export function semanticPermissionRefinement(req: PolicyDecisionInput): ToolPermissionRefinement | undefined {
  const check = req.tool.checkPermissions;
  const ctx = req.permissionCheckContext ?? {
    cwd: req.cwd,
    permissionMode: req.mode ?? "ask",
  };
  if (!check) return undefined;
  try {
    const out = check.call(req.tool, req.input, ctx);
    if (out === undefined) return undefined;
    if ((out.decision === "ask" || out.decision === "deny") && typeof out.reason === "string" && out.reason.length > 0) {
      return out;
    }
    return {
      decision: "ask",
      reason: `tool-specific permission check for ${req.tool.name} returned a malformed result`,
      severity: "hard",
      ruleSettleable: false,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      decision: "ask",
      reason: `tool-specific permission check for ${req.tool.name} failed: ${message}`,
      severity: "hard",
      ruleSettleable: false,
    };
  }
}

/** Compose the tool-authored refinement with the already-complete generic
 * matrix. This outer composition is why the seam cannot bypass anything: a
 * generic deny always wins; `deny` and `ask` only move the outcome upward in
 * the deny > ask > allow lattice. Session fallback grants therefore answer
 * generic asks but never erase a tool-specific constraint. */
export function composeSemanticRefinement(
  generic: PolicyDecisionDetailed,
  semantic: ToolPermissionRefinement | undefined,
  req: PolicyDecisionInput,
  severityOf: () => "hard" | "soft",
): PolicyDecisionDetailed {
  if (!semantic || generic.decision === "deny") return generic;
  const dangerous = generic.dangerousCommand ? { dangerousCommand: true as const } : {};
  if (semantic.decision === "deny") {
    return {
      decision: "deny",
      reason: semantic.reason,
      provenance: { kind: "tool-semantic", detail: req.tool.name },
      matrixStep: generic.matrixStep,
      ...dangerous,
    };
  }
  if (
    semantic.ruleSettleable !== false &&
    generic.decision === "allow" &&
    (generic.provenance.kind === "allow-rule" || generic.provenance.kind === "fallback-allow")
  ) {
    return generic;
  }
  const severity = severityOf();
  if (generic.decision === "ask") {
    return {
      ...generic,
      reason: `${generic.reason} Tool-specific check: ${semantic.reason}`,
      severity,
    };
  }
  return {
    decision: "ask",
    reason: semantic.reason,
    provenance: semantic.policyDetail ? { kind: "tool-policy", detail: semantic.policyDetail } : { kind: "tool-semantic", detail: req.tool.name },
    matrixStep: generic.matrixStep,
    severity,
    ...dangerous,
  };
}
