// Step continuation decisions.
// After the assistant message is sealed and early exits are ruled out, the
// loop decides what THIS step means for the run:
//
//   continue  — re-enter the turn loop: an interrupt/truncation resume, a
//               mid-stream steer with no dispatched tools, or a text-only
//               soft-continue nudge. Carry mutations ride on the outcome.
//   end       — the conversational end: cache-warm offer, status idle, done.
//   dispatch  — admitted tool calls execute this step (executeTurnTools).
//
// Before this module the decision chain was a sequence of inline `continue`/
// `return` statements mutating loop-carried state implicitly; the tagged
// outcome makes every transition inspectable and testable in isolation.

import type { ProviderMessage, ProviderToolDef } from "@codepilot/contracts/chatProvider.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentDeps, AgentRunResult } from "@codepilot/kernel/agentTypes.js";
import type { ToolScheduler } from "../toolScheduler.js";
import { OUTPUT_STARVED_TRUNCATION_RESUME, TRUNCATION_RESUME, STEERED_BEFORE_START_CALL, looksLikePseudoToolCall } from "../agentResume.js";
import { hasUnfinishedPlan, isWaitingForUser } from "../agentPlan.js";
import type { ResumeLadder } from "./resumePolicy.js";
import { offerCacheWarm } from "./cacheWarmController.js";

type StepOutcome =
  | {
      kind: "continue";
      /** Append to the cross-turn resumed-text carry (truncation/interrupt). */
      resumedTextAppend?: string | undefined;
      /** Provider-only nudge injected on the next iteration. */
      pendingProviderResume?: string | undefined;
      /** Disable reasoning controls for the next provider stream only. */
      disableReasoningForOutputRecovery?: boolean | undefined;
      /** Mark the run's one output-starvation control recovery as spent. */
      outputBudgetRecoveryUsed?: boolean | undefined;
      /** The tool scheduler was discarded; caller must null its reference. */
      schedulerConsumed?: boolean | undefined;
    }
  | { kind: "end"; result: AgentRunResult }
  | {
      kind: "dispatch";
      truncated: boolean;
      schedulerConsumed?: boolean | undefined;
    };

interface StepContinuationInput {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  resumeLadder: ResumeLadder;
  interruptedForResume: boolean;
  steeredMidStream: boolean;
  finishReason: string;
  sawError: string | null;
  toolCalls: ToolUseBlock[];
  toolScheduler: ToolScheduler | null;
  discardScheduler: (waitForInFlight?: boolean) => Promise<void>;
  assistantText: string[];
  resumedText: string;
  outputBudgetRecoveryUsed: boolean;
  history: readonly Event[];
  produced: readonly Event[];
  sawToolCalls: boolean;
  lockToolsThisTurn: boolean;
  reachedTurnBudget: boolean;
  lastInputTokens: number;
  sendMessages: ProviderMessage[];
  providerTools: ProviderToolDef[];
  liveContext: string | undefined;
  wrapUpTrailingUser: string | undefined;
}

export async function decideStepOutcome(input: StepContinuationInput): Promise<StepOutcome> {
  const { deps, emit, resumeLadder, toolCalls, assistantText, produced, sawToolCalls, reachedTurnBudget } = input;

  // A mid-stream interrupt was salvaged for continuation: the partial text is
  // now persisted (assistant message above) and `pendingProviderResume` is
  // set to INTERRUPT_RESUME. Carry the partial into `resumedText` (so it
  // prefixes the final answer) and re-enter the outer turn loop to continue —
  // same shape as a truncation resume, but triggered by a dropped connection.
  if (input.interruptedForResume) {
    return { kind: "continue", resumedTextAppend: assistantText.join("") };
  }

  // Mid-stream steer: the partial text is persisted as its own assistant
  // message; re-enter the turn loop so the turn loop's drain step turns the
  // queued steer into a user message and the model samples a fresh response.
  // The partial is NOT folded into resumedText.
  // Tool calls streamed before the cut follow retryGate's seal rule: nothing
  // gates early starts on a pending steer, so a call may already have run.
  // Unstarted calls get a steer stub and never run; started ones finish and
  // the drain below writes their REAL result. The steer lands next turn.
  const schedulerConsumed = false;
  if (input.steeredMidStream) {
    if (toolCalls.length === 0 || !input.toolScheduler) {
      await input.discardScheduler(true);
      return { kind: "continue", schedulerConsumed: true };
    }
    input.toolScheduler.stubMatching(() => true, {
      content: STEERED_BEFORE_START_CALL,
      isError: true,
      error: { code: "superseded", retryable: true, origin: "user" },
    });
  }

  const truncated = !input.sawError && (input.finishReason === "length" || input.finishReason === "max_tokens");
  resumeLadder.noteTruncated(truncated);
  const visibleOutput = assistantText.join("").trim();
  if (truncated && toolCalls.length === 0 && visibleOutput.length === 0 && !input.outputBudgetRecoveryUsed && resumeLadder.mayResumeTruncation()) {
    return {
      kind: "continue",
      pendingProviderResume: OUTPUT_STARVED_TRUNCATION_RESUME,
      disableReasoningForOutputRecovery: true,
      outputBudgetRecoveryUsed: true,
    };
  }
  if (truncated && toolCalls.length === 0 && resumeLadder.mayResumeTruncation()) {
    return {
      kind: "continue",
      resumedTextAppend: assistantText.join(""),
      pendingProviderResume: TRUNCATION_RESUME,
    };
  }

  if (toolCalls.length === 0) {
    const finalText = input.resumedText + assistantText.join("");
    const trimmed = finalText.trim();
    const allEvents = [...input.history, ...produced];

    const textOnly = resumeLadder.decideTextOnlyEnd({
      sawError: input.sawError,
      trimmed,
      sawToolCalls,
      lockToolsThisTurn: input.lockToolsThisTurn,
      planUnfinished: hasUnfinishedPlan(allEvents),
      waitingForUser: isWaitingForUser(trimmed),
      pseudoToolCall: looksLikePseudoToolCall(trimmed),
      steerPending: deps.peekSteering?.() === true,
      truncationExhausted: truncated && toolCalls.length === 0 && !resumeLadder.mayResumeTruncation(),
    });
    if (textOnly.kind === "resume") {
      return { kind: "continue", pendingProviderResume: textOnly.nudge };
    }
    if (textOnly.kind === "continue") {
      return { kind: "continue" };
    }

    // Normal conversational end. Deliberately do NOT auto-complete unfinished
    // plan steps (incomplete work stays visible; the model or user
    // advances them).
    // Offer this turn's exact request as a prompt-cache warm candidate. The
    // session decides (cost-gated) whether to keep the cached prefix alive
    // during the idle gap by replaying it with a 1-token output cap. We
    // capture the SAME messages/tools/system just streamed — a faithful,
    // drift-free replay — and never fire it ourselves.
    offerCacheWarm({
      deps,
      sawError: input.sawError,
      lastInputTokens: input.lastInputTokens,
      sendMessages: input.sendMessages,
      providerTools: input.providerTools,
      liveContext: input.liveContext,
      wrapUpTrailingUser: input.wrapUpTrailingUser,
      lockToolsThisTurn: input.lockToolsThisTurn,
    });
    await emit({ type: "status", status: "idle" });
    return {
      kind: "end",
      result: {
        events: produced,
        hadToolCalls: sawToolCalls,
        finalText,
        reachedTurnBudget,
        stopReason: "completed",
      },
    };
  }

  return {
    kind: "dispatch",
    truncated,
    ...(schedulerConsumed ? { schedulerConsumed } : {}),
  };
}
