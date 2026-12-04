// Main agent loop: stream from ChatProvider, tools, convergence, resume.

import { randomUUID } from "node:crypto";
import type {
  Event,
} from "../../types.js";
import { summarizeToolActivityForReview } from "../../permissions/permissionClassifier.js";
import { DoomLoopDetector } from "../doomLoop.js";
import {
  sleepUnlessAborted,
} from "../agent-resume.js";
import type { AgentDeps, AgentRunInput, AgentRunResult } from "../agent-types.js";
import { resolveRunConfig } from "./runConfig.js";
import {
  type TurnProgressState,
} from "./executeTurnTools.js";
import { SealLadder } from "./sealLadder.js";
import { ResumeLadder } from "./resumePolicy.js";
import { runStep, type StepCarry } from "./stepRunner.js";

export async function runAgent(
  rawInput: AgentRunInput,
  deps: AgentDeps
): Promise<AgentRunResult> {
 // Hosts often pass their live transcript array, which their `onEvent`
 // appends to. Without a snapshot every event of this run would be in both
 // `history` and `produced`, so the model would see the user's prompt again
 // after each tool result and re-run it (e.g. asking the same question twice).
  let input: AgentRunInput = { ...rawInput, history: rawInput.history.slice() };
  const {
    maxTurns,
    configuredMax,
    convergenceCap,
    contextWindow,
    windDownAt,
    hardSlack,
    noProgressSoft,
    noProgressStrong,
    noProgressLock,
    noExplorationSoft,
    noExplorationStrong,
    noExplorationLock,
    remainingNudgeAt,
    agentMode,
    turnRetries,
    hardBudget,
    autoTrigger,
    policy,
    contextBudget,
    maxUnfoldedToolResults,
    stableSizeFold,
    foldStubMemo,
    planStallTurns: PLAN_STALL_TURNS,
  } = resolveRunConfig(deps);
  const produced: Event[] = [];
  const doomLoop = new DoomLoopDetector(deps.dedupCache, deps.config.doomLoop);
 // Plan-progress tracking: if the model keeps calling tools but the plan
 // never advances (no step moves to completed/in_progress), it's spinning.
 // After PLAN_STALL_TURNS turns of no progress we surface a stall notice via
 // the live runtime_context (NOT as a fake user message — that pollutes the
 // persisted transcript and misleads anyone replaying the session).
  const progress: TurnProgressState = {
    planProgressSig: "",
    turnsSincePlanProgress: 0,
    planStalled: false,
    turnsSinceNoProgress: 0,
    turnsSinceNoExploration: 0,
    consecutiveFailureTurns: 0,
    seenReadCommandSigs: new Set<string>(),
    priorIntentText: "",
    madeDurableProgress: false,
    madeExplorationProgress: false,
    turnToolSuccesses: 0,
    turnToolFailures: 0,
  };
  const emit = async (e: Event): Promise<void> => {
 // Stamp a wall-clock timestamp on content-bearing events (if not already
 // set) so UIs can show the real time of each message / tool call / result
 // — including after a replay, where the client-side receive time is wrong.
    if (
      (e.type === "message" || e.type === "tool_call" || e.type === "tool_result") &&
      e.ts === undefined
    ) {
      e.ts = Date.now();
    }
    produced.push(e);
    if (deps.onEvent) await deps.onEvent(e);
  };
 // Host-only notices (retries): shown to the user, never part of the run's
 // transcript.
  const emitAux = async (e: Event): Promise<void> => {
    if (deps.onEvent) await deps.onEvent(e);
  };
 // Cross-step state of the run: every mutation the step pipeline makes to
 // one of these fields is visible to the next step. The orchestrator loop
 // below only reads carry for ceiling control and the final result shape.
  const carry: StepCarry = {
    input,
    produced,
    lastInputTokens: Math.max(0, deps.lastProviderInputTokens ?? 0),
    pendingProviderResume: input.systemContinue?.trim() ? input.systemContinue : null,
    resumedText: "",
    interruptResumes: 0,
    toolAvailabilityNoticeSig: "",
    sawToolCalls: false,
    reachedTurnBudget: false,
  };

 // Evidence for the auto-permission reviewer: the objective plus a rolling
 // summary of what the run has actually done. Computed lazily — most tool
 // calls never reach the classifier.
  const reviewEvidence = (): {
    goal?: string;
    recentActivity?: string;
  } => {
    let goal = carry.input.userText?.trim();
    if (!goal) {
      for (let i = carry.input.history.length - 1; i >= 0; i--) {
        const e = carry.input.history[i]!;
        if (e.type !== "message" || e.role !== "user") continue;
        const text = e.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("\n")
          .trim();
        if (text) {
          goal = text;
          break;
        }
      }
    }
    const recentActivity = summarizeToolActivityForReview([...carry.input.history, ...produced]);
    return {
      ...(goal ? { goal } : {}),
      ...(recentActivity ? { recentActivity } : {}),
    };
  };
 // Skip emitting a `role:"user"` transcript event for a Stop-hook continue
 // (systemContinue) or a resume: the continue feedback flows via
 // systemContinue, a resume reuses the existing history, and a new user
 // bubble would fake human input in the UI / persisted JSONL.
  const suppressUserEvent =
    !!input.systemContinue || !!input.resume || !!input.userAlreadyEmitted;
  const userImages = suppressUserEvent ? undefined : input.images;
  if (!suppressUserEvent) {
    const userMessageId = `msg_${randomUUID()}`;
    const userEvent: Event = {
      type: "message",
      id: userMessageId,
      role: "user",
      content: [{ type: "text", text: input.userText }],
      ...(input.images?.length ? { images: input.images } : {}),
      ...(input.files?.length ? { files: input.files } : {}),
    };
    await emit(userEvent);
  }

  const totalUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const resumeLadder = new ResumeLadder();

  let hitMaxTurns = false;
  /** Sub-agents get one extra synthesis turn after the configured cap so a
   * budget hit becomes "finish writing your conclusion" instead of an error. */
  let subagentSynthesisBonus = false;
  // Backoff and size-shrink state for failed attempts sealed after a tool started.
  const sealLadder = new SealLadder();
  // Static step configuration: everything resolveRunConfig computed plus the
  // wind-down thresholds. `subagentSynthesisBonus` is re-synced each step.
  const stepCfg = {
    agentMode,
    turnRetries,
    autoTrigger,
    contextWindow,
    hardBudget,
    policy,
    contextBudget,
    maxUnfoldedToolResults,
    stableSizeFold,
    foldStubMemo,
    planStallTurns: PLAN_STALL_TURNS,
    windDownAt,
    remainingNudgeAt,
    maxTurns,
    subagentSynthesisBonus: false,
    subagentProfile: deps.subagentProfile,
    noProgress: { soft: noProgressSoft, strong: noProgressStrong, lock: noProgressLock },
    noExploration: { soft: noExplorationSoft, strong: noExplorationStrong, lock: noExplorationLock },
  };
  for (let turn = 0; ; turn++) {
    const sealBackoffWaitMs = sealLadder.takeBackoffWaitMs();
    if (sealBackoffWaitMs > 0) await sleepUnlessAborted(sealBackoffWaitMs, deps.signal);
    if (deps.signal?.aborted) {
      break;
    }
    // Absolute ceiling. `maxTurns` is the configured hard cap; `windDownAt`
    // adds the convergence backstop a few turns of slack above the wind-down
    // point so that even a provider ignoring `toolChoice:"none"` cannot loop
    // forever. Whichever fires first stops the run.
    const hardCeiling = Math.min(
      maxTurns,
      Number.isFinite(windDownAt) ? windDownAt + hardSlack : Number.POSITIVE_INFINITY,
    );
    if (turn >= hardCeiling) {
      if (deps.isSubagent === true && !subagentSynthesisBonus && Number.isFinite(hardCeiling)) {
        // Soft landing: allow exactly one more turn dedicated to synthesizing.
        subagentSynthesisBonus = true;
        carry.reachedTurnBudget = true;
      } else {
        hitMaxTurns = true;
        carry.reachedTurnBudget = true;
        break;
      }
    }

    stepCfg.subagentSynthesisBonus = subagentSynthesisBonus;
    const step = await runStep({
      deps,
      emit,
      emitAux,
      doomLoop,
      reviewEvidence,
      progress,
      sealLadder,
      resumeLadder,
      carry,
      turn,
      userImages,
      totalUsage,
      config: stepCfg,
    });
    if (step.kind === "end") return step.result;
    if (step.kind === "break") break;
  }

  // Turn-cap stops: main-session runs surface a recoverable error so the UI
  // isn't a silent idle. Sub-agents do NOT — they already got wind-down + a
  // synthesis bonus turn; assessSubagentOutcome uses whatever conclusion text
  // was produced. Emitting an error here made parents treat soft landings as
  // failures ("Reached the sub-agent step budget").
  if (hitMaxTurns && deps.isSubagent !== true) {
    // Distinguish which ceiling actually stopped the run so the guidance is
    // accurate: a user-set maxTurns is raised in config, whereas the
    // convergence backstop fired because the model kept calling tools even
    // after tools were disabled for wind-down.
    const stoppedByMaxTurns = Number.isFinite(maxTurns) && maxTurns <= convergenceCap;
    const cap = stoppedByMaxTurns
      ? Number.isFinite(maxTurns)
        ? String(maxTurns)
        : String(configuredMax)
      : String(convergenceCap);
    await emit({
      type: "error",
      message: stoppedByMaxTurns
        ? `Reached maxTurns (${cap}): the model was still calling tools, so the run ` +
          `stopped before finishing. Send another message to continue the conversation, ` +
          `or raise/remove maxTurns in config for long tasks.`
        : `Reached the convergence limit (${cap} turns): the model kept calling tools ` +
          `instead of answering, so the run stopped. Send another message to continue, ` +
          `or raise/disable convergenceCap in config for genuinely long tasks.`,
      recoverable: true,
    });
  }
  // Intentional cancel (Stop): go idle quietly — do not emit an error row
  // ("Something went wrong" / AbortError). Follow-ups inject via steer;
  // the queue still drains from session.prompt's finally when a run ends.

  await emit({ type: "status", status: "idle" });
  return {
    events: produced,
    hadToolCalls: carry.sawToolCalls,
    finalText: "",
    reachedTurnBudget: carry.reachedTurnBudget,
  };
}
