// StepPolicy contract: convergence/stall heuristics as pure, ablatable units.

import type { AgentRunResult } from "@codepilot/kernel/agentTypes.js";
import type { StepCarry, StepContext } from "./agent-run/stepRunner.js";
import type { TurnProgressState } from "./agent-run/executeTurnTools.js";

export type PolicyVerdict =
  | {
      readonly kind: "notice";
      readonly text: string;
      readonly budgetWarning?: boolean | undefined;
    }
  | {
      readonly kind: "lockTools";
      readonly scope: "turn";
      readonly budgetWarning?: boolean | undefined;
    }
  | {
      readonly kind: "wrapUp";
      readonly text: string;
      readonly budgetWarning?: boolean | undefined;
    };

export interface AttributedPolicyVerdict {
  readonly policy: string;
  readonly verdict: PolicyVerdict;
}

/** Read-only beforeSend input. Snapshots are constructed at the step boundary;
 * policies must not capture them for use in a later step. The progress object
 * is the run-owned mutable accounting handle for afterStep. */
export interface PolicyContext {
  readonly turn: number;
  readonly progress: TurnProgressState;
  readonly carry: Readonly<StepCarry>;
  readonly config: Readonly<StepContext["config"]>;
}

/** Dispatch outcome summary handed to afterStep for progress accounting. */
export interface StepOutcomeSummary {
  readonly kind: "continue" | "break" | "end";
  readonly result?: AgentRunResult | undefined;
  readonly sawToolCalls: boolean;
  readonly turnToolSuccesses: number;
  readonly turnToolFailures: number;
  readonly dispatched: boolean;
  readonly toolCallCount: number;
  readonly assistantText: string;
  readonly planSigBefore: string;
  readonly planProgressSig: string;
  readonly planChanged: boolean;
  readonly madeDurableProgress: boolean;
  readonly madeExplorationProgress: boolean;
  readonly seenReadCommandSigs: ReadonlySet<string>;
  readonly verdicts: readonly AttributedPolicyVerdict[];
}

export interface StepPolicy {
  readonly name: string;
  beforeSend?(ctx: PolicyContext): readonly PolicyVerdict[];
  afterStep?(ctx: PolicyContext, outcome: StepOutcomeSummary): void;
}
