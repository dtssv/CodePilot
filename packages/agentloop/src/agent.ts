// Agent loop: stream from the ChatProvider, parse tool calls, run permission
// checks, execute tools, append results, and loop until no more tool calls.
// Layout: agent.ts (barrel); agent-types.ts; agent-run/ (main loop, agent-run.ts shim);
// agent-messages.ts (messages + tool defs + streamOnce); agent-tools.ts
// (runOneTool + token estimates); agent-barrier.ts (abort + parallel barrier);
// agent-convergence.ts (caps / stall / live context); agent-resume.ts
// (truncation / overflow resume); agent-plan.ts (plan / soft-stop heuristics).

import { runAgent } from "./agent-run/index.js";
import type { AgentDeps, AgentRunInput, AgentRunResult } from "@codepilot/agentkernel/types.js";
import type { StepPolicy } from "./stepPolicy.js";

export type { AgentDeps, AgentRunInput, AgentRunResult } from "@codepilot/agentkernel/types.js";
export type { AttributedPolicyVerdict, PolicyContext, PolicyVerdict, StepOutcomeSummary, StepPolicy } from "./stepPolicy.js";
export {
  defaultStepPolicies,
  noExplorationPolicy,
  noProgressPolicy,
  planStallPolicy,
  rewordedSpinPolicy,
  windDownPolicy,
} from "./stepPolicies.js";
export { runAgent };

/** One agent-loop instance. `run` is the complete behavior of today's
 * `runAgent`; factory options only select kernel-internal specializations. */
export interface Agent {
  run(input: AgentRunInput, deps: AgentDeps): Promise<AgentRunResult>;
}

export interface AgentFactoryOptions {
  /** Convergence/heuristic policy set. Undefined = all default policies. */
  readonly policies?: readonly StepPolicy[];
  /** Headless specialization: suppresses interactive wrap-up guidance once
   * the consuming policies are migrated. Wiring only; default behavior is unchanged. */
  readonly headless?: boolean;
}

export type AgentFactory = (opts?: AgentFactoryOptions) => Agent;

export const defaultAgentFactory: AgentFactory = (opts) => ({
  run: (input, deps) => runAgent(input, deps, opts),
});
export { isTransientError } from "@codepilot/providers/transientError.js";

// Re-export public helpers so existing `from "./agent.js"` / test imports keep working.
export {
  isAbortError,
  isAbortMessage,
  isParallelSafeTool,
  runToolsWithBarrier,
} from "./agent-barrier.js";
export {
  enforceToolResultBudget,
  MAX_TOOL_RESULT_CHARS_PER_MESSAGE,
} from "./agent-toolBudget.js";
export {
  buildLiveContext,
  buildProgressLedger,
  windowEventsForProgressLedger,
  LEDGER_USER_TURN_WINDOW,
} from "./agent-convergence.js";
export {
  looksLikePseudoToolCall,
  isContextOverflowError,
} from "./agent-resume.js";
export {
  hasUnfinishedPlan,
  isWaitingForUser,
  looksLikeIncompleteTurn,
} from "./agent-plan.js";