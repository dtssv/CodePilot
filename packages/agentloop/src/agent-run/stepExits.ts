// Early step-exit sealing.
// Two ways a turn ends the whole run right after the stream settles, both
// requiring the admitted tool calls to be SEALED rather than dropped:
//
//  1. interruptedByError — the stream died mid-turn and retryGate's
//     regenerate path gave up: no admitted call ever started, so each is
//     closed with a not-started stub to keep tool_use/tool_result paired.
//  2. stoppedByUser — the user hit Stop mid-stream: admitted calls seal by
//     evidence (real result / outcome_unknown / cancelled stub).
//
// Both end in `status: idle` + the run's return shape. Centralizing them here
// makes the step lifecycle explicit: stream → seal assistant → (early exits)
// → dispatch tools → next step.

import type { StopReason } from "@codepilot/kernel/stopReason.js";
import type { AgentDeps, AgentRunResult } from "@codepilot/kernel/agentTypes.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import { isAbortMessage } from "../agentBarrier.js";
import type { ToolCallSnapshot } from "../toolScheduler.js";
import { unexecutedInvocationFinished } from "@codepilot/kernel/toolInvocation.js";
import { STREAM_INTERRUPTED_CALL } from "../agentResume.js";
import { sealUserAbortedTurn } from "./turnAbortSeal.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

interface StepExitInput {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  sawError: string | null;
  toolCalls: ToolUseBlock[];
  toolScheduler: import("../toolScheduler.js").ToolScheduler | null;
  abortedAtSeal: ToolCallSnapshot[] | null;
  produced: readonly Event[];
  sawToolCalls: boolean;
  assistantText: string[];
  reachedTurnBudget: boolean;
}

interface StepExit {
  /** The run ends here with this result. */
  result: AgentRunResult;
  /** The scheduler was consumed/nulled by the exit path. */
  schedulerConsumed: boolean;
}

function endRun(produced: readonly Event[], sawToolCalls: boolean, finalText: string, reachedTurnBudget: boolean, stopReason: StopReason): AgentRunResult {
  return {
    events: produced,
    hadToolCalls: sawToolCalls,
    finalText,
    reachedTurnBudget,
    stopReason,
  };
}

/** Evaluate the two early-exit conditions in their original order. Returns
 * null when neither applies and the step proceeds to tool dispatch. */
export async function evaluateStepExits(input: StepExitInput): Promise<StepExit | null> {
  const { deps, emit, sawError, toolCalls, produced, sawToolCalls, assistantText, reachedTurnBudget } = input;
  const finalText = () => assistantText.join("");

  if (sawError && !deps.signal?.aborted && !isAbortMessage(sawError)) {
    // Only reachable through retryGate's regenerate branch, so none of these
    // calls started: close each persisted tool_use with a not-started stub so
    // the transcript and the UI rows stay paired.
    for (const tc of toolCalls) {
      const error = {
        code: "interrupted",
        retryable: true,
        origin: "runtime",
      } as const;
      await emit(unexecutedInvocationFinished(tc, deps.tools.get(tc.name), error)).catch(() => undefined);
      await emit({
        type: "tool_result",
        toolCallId: tc.id,
        name: tc.name,
        content: STREAM_INTERRUPTED_CALL,
        isError: true,
        error,
      });
    }
    await emit(withRecoveryHint({ type: "error", message: sawError, recoverable: true }));
    // The stream failed mid-turn: any tool calls we did receive may have
    // been parsed from truncated input. Do NOT execute them — end the run
    // and let the caller (or the next user message) retry cleanly.
    if (toolCalls.length > 0) {
      await emit({ type: "status", status: "idle" });
      return {
        result: endRun(produced, sawToolCalls, finalText(), reachedTurnBudget, "error"),
        schedulerConsumed: false,
      };
    }
    return null;
  }

  if (deps.signal?.aborted || (sawError && isAbortMessage(sawError))) {
    // User stop: write a result for every admitted call so the persisted
    // tool_use blocks stay paired and no started call loses its evidence —
    // the real result if it finished, outcome UNKNOWN if it was still running
    // (it got the abort), a not-started stub otherwise.
    const stopped = input.toolScheduler;
    if (stopped && stopped.length > 0) {
      await sealUserAbortedTurn({
        scheduler: stopped,
        abortedAtSeal: input.abortedAtSeal,
        deps,
        emit,
      });
    }
    await emit({ type: "status", status: "idle" });
    return {
      result: endRun(produced, sawToolCalls, finalText(), reachedTurnBudget, "user_stop"),
      schedulerConsumed: true,
    };
  }

  return null;
}
