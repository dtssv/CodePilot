// Public barrel — re-exports the permissions surface.

export {
  bashSensitiveReadHit,
  isSandboxEscalation,
  literalRule,
  matchRule,
  normalizeBashPrimary,
  primaryArgOf,
  stripLeadingCd,
} from "./bashRules.js";
export {
  describeSandboxEscalationScope,
  escalationScopeFor,
  escalationScopeFromInput,
  normalizeSandboxEscalationScope,
} from "./escalationScope.js";
export {
  type PermissionCheckResult,
  PermissionEngine,
  type RuleBuckets,
  type RuleEffect,
} from "./permissionEngine.js";
export { buildPermissionRequest, sandboxEscalationPermissionInput, writeDenialFolderGrant } from "./permissionRequestBuilder.js";
export {
  listPersistedRules,
  persistRule,
  removePersistedRule,
} from "./persist.js";
export {
  evaluatePermissionPolicy,
  evaluatePermissionPolicyDetailed,
  type PolicyDecisionDetailed,
  type PolicyDecisionInput,
  type PolicyDecisionResult,
  type PolicyDecisionRules,
  type PolicyProvenance,
  PREFLIGHT_POLICY_MATRIX_STEPS,
  type PreflightPolicyMatrixStep,
  permissionDenialContent,
} from "./policyDecision.js";
