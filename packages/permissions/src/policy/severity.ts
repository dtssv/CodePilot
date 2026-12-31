// Whether an ask may be answered by a classifier, or only by a person.

import { isSandboxEscalation } from "../bashRules.js";
import { bashEscalationHardFloorHit } from "../bashHardFloor.js";
import { workspaceBoundaryStep } from "./boundary.js";
import { semanticPermissionRefinement } from "./refinement.js";
import { type PolicyDecisionInput, type PolicyFacts, policyFacts } from "./request.js";
import { escalationRequestUnneeded, restrictingRule, undecidableRule } from "./rules.js";
import { scanSensitiveFloor } from "./sensitiveFloor.js";
import { analyzeCodeModeInput } from "../codeModeRisk.js";

/** Independent of which step asked: an ask from a soft default is still hard
 * when any hard condition coexists. */
export function scanAskSeverity(req: PolicyDecisionInput, facts: PolicyFacts = policyFacts(req)): "hard" | "soft" {
  const { view, writes } = facts;
  if (req.tool.name === "code_mode" && analyzeCodeModeInput(req.input).opaque) return "hard";
  if (scanSensitiveFloor(req, facts)) return "hard";
  // Workspace-boundary asks are explicit user-authorization floors: a
  // classifier/hook may not silently approve crossing out of the workspace.
  const boundary = workspaceBoundaryStep(facts);
  if (boundary?.decision === "ask" && boundary.provenance.kind === "workspace-boundary") return "hard";
  // Needs an explicit folder grant.
  if (writes.some((path) => req.sandboxExpandFor?.(path))) return "hard";
  if (restrictingRule(facts, "ask")) return "hard";
  if (view) {
    if (undecidableRule(req, view.parsed)) return "hard";
    if (isSandboxEscalation(req.input) && !req.escalationGranted && !escalationRequestUnneeded(req, view)) return "hard";
    if (bashEscalationHardFloorHit(view.source, view.cwd)) return "hard";
  }
  const semantic = semanticPermissionRefinement(req);
  return semantic?.decision === "ask" && semantic.severity === "hard" ? "hard" : "soft";
}
