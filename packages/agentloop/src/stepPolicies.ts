// Default convergence/stall policies. Ordering is semantic for afterStep:
// reworded-spin classification must land before the progress ladders consume it.

import { questionSimilarity, QUESTION_SIMILARITY_THRESHOLD } from "@codepilot/kernel/doomLoop.js";
import type { StepPolicy } from "./stepPolicy.js";
import { decideWindDown } from "./agent-run/windDown.js";

function planIsStalled(ctx: {
  progress: {
    planProgressSig: string;
    planStalled: boolean;
    turnsSincePlanProgress: number;
  };
  config: { planStallTurns: number };
}): boolean {
  return ctx.progress.planProgressSig !== "" && (ctx.progress.planStalled || ctx.progress.turnsSincePlanProgress >= ctx.config.planStallTurns);
}

export const planStallPolicy: StepPolicy = {
  name: "planStall",
  afterStep(ctx, outcome) {
    // A plan advance clears both the streak and any active stall notice; a
    // tool turn that leaves the signature unchanged extends the streak.
    const progress = ctx.progress;
    if (outcome.planChanged) {
      progress.planProgressSig = outcome.planProgressSig;
      progress.turnsSincePlanProgress = 0;
      progress.planStalled = false;
    }
    if (outcome.dispatched && outcome.toolCallCount > 0 && outcome.planProgressSig === outcome.planSigBefore && outcome.planProgressSig !== "") {
      progress.turnsSincePlanProgress++;
    }
    if (!outcome.planChanged && progress.turnsSincePlanProgress >= ctx.config.planStallTurns && progress.planProgressSig !== "") {
      progress.planStalled = true;
    }
  },
};

export const windDownPolicy: StepPolicy = {
  name: "windDown",
  beforeSend(ctx) {
    const decision = decideWindDown({
      turn: ctx.turn,
      windDownAt: ctx.config.windDownAt,
      remainingNudgeAt: ctx.config.remainingNudgeAt,
      isSubagent: ctx.config.isSubagent,
      subagentProfile: ctx.config.subagentProfile,
      subagentSynthesisBonus: ctx.config.subagentSynthesisBonus,
      turnsSinceNoProgress: ctx.progress.turnsSinceNoProgress,
      turnsSinceNoExploration: ctx.progress.turnsSinceNoExploration,
      consecutiveFailureTurns: ctx.progress.consecutiveFailureTurns,
      noProgress: ctx.config.noProgress,
      noExploration: ctx.config.noExploration,
      doomLoopNotice: ctx.progress.doomLoopNotice,
      planStalled: planIsStalled(ctx),
    });
    if (ctx.progress.doomLoopNotice) ctx.progress.doomLoopNotice = undefined;
    const verdicts = [];
    if (decision.lockToolsThisTurn) {
      verdicts.push({
        kind: "lockTools",
        scope: "turn",
        budgetWarning: decision.budgetWarning,
      } as const);
    }
    if (decision.wrapUpTrailingUser !== undefined) {
      verdicts.push({
        kind: "wrapUp",
        text: decision.wrapUpTrailingUser,
        budgetWarning: decision.budgetWarning,
      } as const);
    }
    for (const text of decision.notices) {
      verdicts.push({
        kind: "notice",
        text,
        budgetWarning: decision.budgetWarning,
      } as const);
    }
    return verdicts;
  },
  afterStep(ctx, outcome) {
    // Tool-less turns are neutral: the model is thinking/answering, not failing.
    if (!outcome.dispatched) return;
    if (outcome.turnToolSuccesses > 0) {
      ctx.progress.consecutiveFailureTurns = 0;
    } else if (outcome.turnToolFailures > 0) {
      ctx.progress.consecutiveFailureTurns++;
    }
  },
};

export const rewordedSpinPolicy: StepPolicy = {
  name: "rewordedSpin",
  afterStep(ctx, outcome) {
    // Near-verbatim restatement vetoes the exploration reset: fresh reads do
    // not count as forward motion when the model is rewording the same plan.
    if (!outcome.dispatched) return;
    const turnIntent = outcome.assistantText.trim();
    ctx.progress.rewordedSpin =
      turnIntent !== "" && ctx.progress.priorIntentText !== "" && questionSimilarity(turnIntent, ctx.progress.priorIntentText) >= QUESTION_SIMILARITY_THRESHOLD;
    if (turnIntent !== "") ctx.progress.priorIntentText = turnIntent;
  },
};

export const noProgressPolicy: StepPolicy = {
  name: "noProgress",
  afterStep(ctx, outcome) {
    // Durable writes or genuinely forward exploration reset the write ladder;
    // tool-less turns neither reset nor extend it.
    if (!outcome.dispatched) return;
    const exploringForward = outcome.madeExplorationProgress && !ctx.progress.rewordedSpin;
    if (outcome.madeDurableProgress || exploringForward) {
      ctx.progress.turnsSinceNoProgress = 0;
    } else if (outcome.toolCallCount > 0) {
      ctx.progress.turnsSinceNoProgress++;
    }
  },
};

export const noExplorationPolicy: StepPolicy = {
  name: "noExploration",
  afterStep(ctx, outcome) {
    // Only durable writes reset the wider exploration track; forward reads
    // hold off the write ladder but still accrue synthesis pressure here.
    if (!outcome.dispatched) return;
    ctx.progress.seenReadCommandSigs.clear();
    for (const sig of outcome.seenReadCommandSigs) ctx.progress.seenReadCommandSigs.add(sig);
    if (outcome.madeDurableProgress) {
      ctx.progress.turnsSinceNoExploration = 0;
    } else if (outcome.toolCallCount > 0) {
      ctx.progress.turnsSinceNoExploration++;
    }
  },
};

export const defaultStepPolicies: readonly StepPolicy[] = [planStallPolicy, windDownPolicy, rewordedSpinPolicy, noProgressPolicy, noExplorationPolicy];
