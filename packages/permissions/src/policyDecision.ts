// Permission policy for one tool call: a pure function of the request, with no
// IO, UI or engine state. Steps run in the published matrix order and the
// first one with an opinion decides.

import { type PolicyDecisionDetailed, PREFLIGHT_POLICY_MATRIX_STEPS, type PreflightPolicyMatrixStep } from "@codepilot/contracts/permissions.js";
import { checkDangerousCommand } from "@codepilot/sandbox/sandbox.js";
import { readBeforeWriteStep, workspaceBoundaryStep } from "./policy/boundary.js";
import { collaborationStep, modeDefaultsStep } from "./policy/modeDefaults.js";
import { composeSemanticRefinement, semanticPermissionRefinement } from "./policy/refinement.js";
import { type PolicyDecisionInput, type PolicyDecisionResult, type PolicyFacts, policyFacts, type StepVerdict } from "./policy/request.js";
import { allowRulesStep, askRulesStep, denyRulesStep, escalationStep, fallbackSettleable, matchAllowRules, ruleProvenance } from "./policy/rules.js";
import { sensitiveFloorStep } from "./policy/sensitiveFloor.js";
import { scanAskSeverity } from "./policy/severity.js";

export {
  PREFLIGHT_POLICY_MATRIX_STEPS,
  type PolicyDecisionDetailed,
  type PolicyProvenance,
  type PreflightPolicyMatrixStep,
} from "@codepilot/contracts/permissions.js";
export type {
  PolicyDecisionInput,
  PolicyDecisionResult,
  PolicyDecisionRules,
} from "./policy/request.js";
export { attributeRuleScope } from "./policy/rules.js";
export { scanSensitiveFloor } from "./policy/sensitiveFloor.js";
export { scanAskSeverity } from "./policy/severity.js";

const STEPS: Record<PreflightPolicyMatrixStep, (facts: PolicyFacts) => StepVerdict | undefined> = {
  "deny-rules": denyRulesStep,
  "sensitive-write-floor": sensitiveFloorStep,
  "workspace-boundary": workspaceBoundaryStep,
  "ask-rules": askRulesStep,
  "sandbox-escalation": escalationStep,
  "allow-rules": allowRulesStep,
  "read-before-write": readBeforeWriteStep,
  "collaboration-memory-policy": collaborationStep,
  "mode-network-sandbox-defaults": modeDefaultsStep,
};

function evaluateBase(facts: PolicyFacts): PolicyDecisionDetailed {
  // Reported whichever step decides, so a soft ask over a destructive command
  // is never adjudicated silently.
  const dangerous = facts.view !== undefined && checkDangerousCommand(facts.view.source).dangerous;
  for (const matrixStep of PREFLIGHT_POLICY_MATRIX_STEPS) {
    const verdict = STEPS[matrixStep](facts);
    if (!verdict) continue;
    return {
      ...verdict,
      matrixStep,
      ...(verdict.decision === "ask" ? { severity: scanAskSeverity(facts.req, facts) } : {}),
      ...(dangerous ? { dangerousCommand: true } : {}),
    };
  }
  throw new Error("policy matrix ended without a verdict");
}

/**
 * Full policy evaluation: the override-strength base layer (config rules,
 * floors, boundaries, mode defaults) first; only when that layer leaves the
 * call at an ask do session always-allow grants get consulted — they settle
 * the ask, and can never turn a base deny or allow into something else.
 * Fallback matching scans the combined override+session rules so a bash
 * chain covered partly by each bucket still counts as covered; pure-override
 * matches are unreachable here because they would already have allowed the
 * call in the base layer.
 */
export function evaluatePermissionPolicyDetailed(req: PolicyDecisionInput): PolicyDecisionDetailed {
  const semantic = semanticPermissionRefinement(req);
  const facts = policyFacts(req);
  const base = evaluateBase(facts);
  let generic = base;
  if (base.decision === "ask") {
    const fallback = req.fallbackAllow;
    if (fallback && fallback.length > 0 && fallbackSettleable(base.provenance)) {
      const combined = [...(req.rules?.allow ?? []), ...fallback];
      const hit = matchAllowRules(facts, combined);
      if (hit && hit.precise) {
        generic = {
          decision: "allow",
          reason: `matched session always-allow "${hit.rule}"`,
          provenance: ruleProvenance(req, "fallback-allow", "allow", hit.rule),
          matrixStep: base.matrixStep,
          ...(base.dangerousCommand ? { dangerousCommand: true } : {}),
        };
      }
    }
  }
  return composeSemanticRefinement(generic, semantic, req, () => scanAskSeverity(req, facts));
}

/**
 * Legacy-shape wrapper over {@link evaluatePermissionPolicy}: strips the
 * structured provenance and maps ask objects back to the bare `"ask"` sentinel
 * so existing consumers and table-driven policy tests keep their contract.
 * New consumers that want machine-readable causes should call
 * `evaluatePermissionPolicyDetailed` (or `PermissionEngine.preflightDetailed`).
 */
export function evaluatePermissionPolicy(req: PolicyDecisionInput): PolicyDecisionResult {
  const detailed = evaluatePermissionPolicyDetailed(req);
  if (detailed.decision === "ask") return "ask";
  return { decision: detailed.decision, reason: detailed.reason };
}

/** Model-facing denial text. Rule-scope denials carry the policy reason —
 * without it the model sees a bare refusal and cannot tell a boundary
 * violation from a forbidden command class, so it retries variations
 * blindly. User-scope denials stay terse: the user gave no reason and
 * inventing one would be noise. */
export function permissionDenialContent(
  toolName: string,
  scope: "once" | "session" | "project" | "user" | "auto" | "rule" | "policy",
  reason: string | undefined,
): string {
  return scope === "rule" && reason ? `permission denied for tool ${toolName}: ${reason}` : `permission denied for tool ${toolName}`;
}
