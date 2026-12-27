// Pre-send policy gate and after-step outcome reporting for one step:
// steering drain, beforeSend verdict collection/folding, and the
// StepOutcomeSummary construction handed to every policy hook.

import type { Event } from "@codepilot/contracts/events.js";
import type { AttributedPolicyVerdict, PolicyContext, StepOutcomeSummary, StepPolicy } from "../stepPolicy.js";
import { defaultStepPolicies } from "../stepPolicies.js";
import type { AgentRunResult } from "@codepilot/kernel/agentTypes.js";
import { drainTurnSteering } from "./drainTurnSteering.js";
import type { TurnProgressFacts } from "./executeTurnTools.js";
import type { StepContext } from "./stepRunner.js";

/** Pre-send gate: drain queued steering and evaluate every policy's
 * beforeSend hook, collecting attributed verdicts and folding them into the
 * turn's lock/wrap-up/budget-warning signals. Genuine user input enters the
 * transcript as a user message (so the model acts on it immediately and it
 * persists on replay); engine-generated notices do NOT — they ride in this
 * turn's runtime_context, so a system notice can never impersonate user
 * input. Notice verdicts join the system notices in verdict order. */
export async function evaluatePreSendGate(args: {
  deps: StepContext["deps"];
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  turn: number;
  progress: PolicyContext["progress"];
  carry: StepContext["carry"];
  cfg: StepContext["config"];
}): Promise<{
  steeringDrain: Awaited<ReturnType<typeof drainTurnSteering>>;
  systemSteerNotices: Awaited<ReturnType<typeof drainTurnSteering>>["notices"];
  policies: readonly StepPolicy[];
  policyCtx: PolicyContext;
  attributedVerdicts: AttributedPolicyVerdict[];
  lockToolsThisTurn: boolean;
  wrapUpTrailingUser: string | undefined;
  budgetWarning: boolean;
}> {
  const { deps, emit, emitAux, turn, progress, carry, cfg } = args;
  const steeringDrain = await drainTurnSteering(deps, emit);
  const systemSteerNotices = steeringDrain.notices;

  const policies = cfg.policies ?? defaultStepPolicies;
  const policyCtx: PolicyContext = { turn, progress, carry, config: cfg };
  const attributedVerdicts: AttributedPolicyVerdict[] = [];
  for (const policy of policies) {
    for (const verdict of policy.beforeSend?.(policyCtx) ?? []) {
      attributedVerdicts.push({ policy: policy.name, verdict });
      await emitAux({
        type: "policy_verdict",
        turn,
        policy: policy.name,
        verdict: verdict.kind,
      });
    }
  }

  let lockToolsThisTurn = false;
  let wrapUpTrailingUser: string | undefined;
  let budgetWarning = false;
  const policyNotices: AttributedPolicyVerdict[] = [];
  for (const attributed of attributedVerdicts) {
    const { verdict } = attributed;
    if (verdict.budgetWarning === true) budgetWarning = true;
    if (verdict.kind === "notice") policyNotices.push(attributed);
    else if (verdict.kind === "lockTools") lockToolsThisTurn = true;
    else wrapUpTrailingUser = verdict.text;
  }
  // Stall/budget detectors only emit signals; this gate is the notice arbiter
  // and keeps at most one policy notice on a step. A lock suppresses notices.
  if (!lockToolsThisTurn && policyNotices.length > 0) {
    const chosen = policyNotices.find((item) => item.policy === "doomLoop") ?? policyNotices.find((item) => item.policy === "planStall") ?? policyNotices[0]!;
    if (chosen.verdict.kind === "notice") systemSteerNotices.push(chosen.verdict.text);
  }
  return {
    steeringDrain,
    systemSteerNotices,
    policies,
    policyCtx,
    attributedVerdicts,
    lockToolsThisTurn,
    wrapUpTrailingUser,
    budgetWarning,
  };
}

/** afterStep outcome reporter: builds the StepOutcomeSummary for one step
 * exit and hands it to every policy hook. `carry` is a call-time input
 * because it evolves across the step via patchCarry reassignment. */
export function makeStepOutcomeReporter(
  policies: readonly StepPolicy[],
  policyCtx: PolicyContext,
  planSigBefore: string,
  progress: PolicyContext["progress"],
  attributedVerdicts: AttributedPolicyVerdict[],
): (carry: StepContext["carry"], kind: StepOutcomeSummary["kind"], result: AgentRunResult | undefined, facts?: TurnProgressFacts) => void {
  return (carry, kind, result, facts) => {
    const outcome: StepOutcomeSummary = {
      kind,
      ...(result !== undefined ? { result } : {}),
      sawToolCalls: carry.sawToolCalls,
      turnToolSuccesses: facts?.turnToolSuccesses ?? 0,
      turnToolFailures: facts?.turnToolFailures ?? 0,
      dispatched: facts !== undefined,
      toolCallCount: facts?.toolCallCount ?? 0,
      assistantText: facts?.assistantText ?? "",
      planSigBefore,
      planProgressSig: facts?.planProgressSig ?? progress.planProgressSig,
      planChanged: facts?.planChanged ?? false,
      madeDurableProgress: facts?.madeDurableProgress ?? false,
      madeExplorationProgress: facts?.madeExplorationProgress ?? false,
      seenReadCommandSigs: facts?.seenReadCommandSigs ?? progress.seenReadCommandSigs,
      verdicts: attributedVerdicts,
    };
    for (const policy of policies) policy.afterStep?.({ ...policyCtx, carry }, outcome);
  };
}
