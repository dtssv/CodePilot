export {
  SUBAGENT_ROLE_BLOCK,
  SUBAGENT_PLAN_ROLE_BLOCK,
  subagentStaticBody,
} from "@codepilot/system-prompt/index.js";
export {
  createSubagentRunner,
  resolveSubagentPermissions,
  resolveWorktreeRoots,
  type SubagentFactoryOptions,
} from "@codepilot/subagent/runner.js";
export { assessSubagentOutcome } from "@codepilot/subagent/outcome.js";
// Output degeneration detectors live in a standalone module (no agent/session
// deps) so the live streaming loop can use them too without a circular import.
// Re-exported here to preserve the existing public import surface.
export {
  detectDegenerateText,
  detectRunawayRepetition,
  detectOutputIssue,
  looksLikePseudoToolCall,
} from "@codepilot/context/textDegeneration.js";