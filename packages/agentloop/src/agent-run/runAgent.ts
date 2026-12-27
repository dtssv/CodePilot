// Main agent loop: stream from ChatProvider, tools, convergence, resume.

import { randomUUID } from "node:crypto";
import type { Event } from "@codepilot/contracts/events.js";
import { summarizeToolActivityForReview, type ReviewEvidence } from "@codepilot/permissions/permissionClassifier.js";
import { buildTranscriptEvidence } from "@codepilot/permissions/reviewEvidence.js";
import { redactForTranscript } from "../redaction.js";
import { DoomLoopDetector } from "@codepilot/kernel/doomLoop.js";
import { sleepUnlessAborted } from "../agentResume.js";
import type { AgentDeps, AgentRunInput, AgentRunResult } from "@codepilot/kernel/agentTypes.js";
import type { AgentFactoryOptions } from "../agent.js";
import { resolveRunConfig } from "./runConfig.js";
import { type TurnProgressState } from "./executeTurnTools.js";
import { SealState } from "./stepDecision.js";
import { ResumeLadder } from "./resumePolicy.js";
import { patchCarry, runStep, type StepCarry, type StepContext } from "./stepRunner.js";
import { RunTranscriptState } from "./transcriptState.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

/** Mutable progress/stall state carried across turns by the agent loop. */
function createInitialProgress(): TurnProgressState {
  return {
    planProgressSig: "",
    turnsSincePlanProgress: 0,
    planStalled: false,
    turnsSinceNoProgress: 0,
    turnsSinceNoExploration: 0,
    consecutiveFailureTurns: 0,
    seenReadCommandSigs: new Set<string>(),
    priorIntentText: "",
    rewordedSpin: false,
    doomLoopNotice: undefined,
  };
}

function createInitialCarry(transcript: RunTranscriptState, input: AgentRunInput, deps: AgentDeps): StepCarry {
  return {
    transcript,
    input,
    lastInputTokens: Math.max(0, deps.lastProviderInputTokens ?? 0),
    pendingProviderResume: input.systemContinue?.trim() ? input.systemContinue : null,
    resumedText: "",
    interruptResumes: 0,
    disableReasoningForOutputRecovery: false,
    outputBudgetRecoveryUsed: false,
    toolAvailabilityNoticeSig: "",
    sawToolCalls: false,
    reachedTurnBudget: false,
  };
}

/** Build the lazy evidence provider for the auto-permission reviewer. */
function makeReviewEvidence(deps: AgentDeps, transcript: RunTranscriptState, getCarry: () => StepCarry): () => ReviewEvidence {
  return (): ReviewEvidence => {
    const carry = getCarry();
    let goal = carry.input.userText?.trim();
    if (!goal) {
      for (let i = carry.transcript.history.length - 1; i >= 0; i--) {
        const e = carry.transcript.history[i]!;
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
    // Shadow-transcript evidence: a bounded, pair-complete snapshot frozen at
    // classification-call start — retries of the same adjudication reuse this
    // capture even as the live transcript keeps moving. The snapshot is the
    // primary evidence; the one-line activity summary only ships when the
    // transcript yields nothing serializable. Redaction is defense in depth:
    // tool results are already redacted at emission, but user/assistant text
    // is not, and the reviewer must never receive raw sensitive values.
    const events = [...carry.transcript.history, ...transcript.produced];
    const snapshot = buildTranscriptEvidence(events);
    if (snapshot) {
      const transcriptText = redactForTranscript(deps, snapshot.text);
      return {
        ...(goal ? { goal } : {}),
        transcript: transcriptText,
        // Coverage accounting reflects what the reviewer actually receives:
        // redaction can shift the length, so count post-redaction with the
        // same chars/4 heuristic the builder uses.
        transcriptTokens: Math.ceil(transcriptText.length / 4),
      };
    }
    const recentActivity = summarizeToolActivityForReview(events);
    return {
      ...(goal ? { goal } : {}),
      ...(recentActivity ? { recentActivity } : {}),
    };
  };
}

/** Emit the run's own user message unless it is a Stop-hook continue or a
 * resume, and return the images that belong on that message. */
async function emitInitialUserMessage(input: AgentRunInput, emit: (e: Event) => Promise<void>): Promise<AgentRunInput["images"]> {
  // Skip emitting a `role:"user"` transcript event for a Stop-hook continue
  // (systemContinue) or a resume: the continue feedback flows via
  // systemContinue, a resume reuses the existing history, and a new user
  // bubble would fake human input in the UI / persisted JSONL.
  const suppressUserEvent = !!input.systemContinue || !!input.resume || !!input.userAlreadyEmitted;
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
  return userImages;
}

function buildStepCfg(args: {
  agentMode: StepContext["config"]["agentMode"];
  turnRetries: number;
  autoTrigger: number;
  contextWindow: number;
  hardBudget: number;
  policy: StepContext["config"]["policy"];
  planStallTurns: number;
  windDownAt: number;
  remainingNudgeAt: number;
  maxTurns: number;
  noProgressSoft: number;
  noProgressStrong: number;
  noProgressLock: number;
  noExplorationSoft: number;
  noExplorationStrong: number;
  noExplorationLock: number;
  deps: AgentDeps;
  factoryOpts: AgentFactoryOptions | undefined;
}): StepContext["config"] {
  const {
    agentMode,
    turnRetries,
    autoTrigger,
    contextWindow,
    hardBudget,
    policy,
    planStallTurns,
    windDownAt,
    remainingNudgeAt,
    maxTurns,
    noProgressSoft,
    noProgressStrong,
    noProgressLock,
    noExplorationSoft,
    noExplorationStrong,
    noExplorationLock,
    deps,
    factoryOpts,
  } = args;
  return {
    agentMode,
    turnRetries,
    autoTrigger,
    contextWindow,
    hardBudget,
    policy,
    planStallTurns,
    windDownAt,
    remainingNudgeAt,
    maxTurns,
    subagentSynthesisBonus: false,
    resteerStreak: 0,
    subagentProfile: deps.subagentProfile,
    isSubagent: deps.isSubagent === true,
    noProgress: {
      soft: noProgressSoft,
      strong: noProgressStrong,
      lock: noProgressLock,
    },
    noExploration: {
      soft: noExplorationSoft,
      strong: noExplorationStrong,
      lock: noExplorationLock,
    },
    policies: factoryOpts?.policies,
    headless: factoryOpts?.headless === true,
  };
}

/** Emit the turn-boundary budget error event when a budget is breached. */
async function emitBudgetExceededIfNeeded(args: {
  totalUsage: { input: number; output: number; costUSD?: number | undefined };
  maxCostUSD: number;
  maxTokens: number;
  turn: number;
  emit: (e: Event) => Promise<void>;
}): Promise<"cost" | "tokens" | null> {
  const { totalUsage, maxCostUSD, maxTokens, turn, emit } = args;
  // Cost/token budget gate, checked at the turn boundary BEFORE spending
  // another request: the cumulative ledger already reflects every completed
  // turn, so a breach here means the next turn would exceed the contracted
  // budget. Ends the run with a persisted audit frame — never silent.
  const observedCost = totalUsage.costUSD ?? 0;
  const observedTokens = totalUsage.input + totalUsage.output;
  const costHit = observedCost >= maxCostUSD;
  const tokensHit = observedTokens >= maxTokens;
  if (!(costHit || tokensHit) || turn <= 0) return null;
  const which = costHit ? "cost" : "tokens";
  await emit({
    type: "budget_exceeded",
    which,
    limit: costHit ? maxCostUSD : maxTokens,
    observed: costHit ? observedCost : observedTokens,
    usage: {
      input: totalUsage.input,
      output: totalUsage.output,
      ...(totalUsage.costUSD !== undefined ? { costUSD: totalUsage.costUSD } : {}),
    },
  }).catch(() => undefined);
  return which;
}

/** Surface a recoverable error when the run stopped at a turn ceiling. */
async function emitTurnCapError(args: {
  hitMaxTurns: boolean;
  deps: AgentDeps;
  maxTurns: number;
  convergenceCap: number;
  configuredMax: number | undefined;
  emit: (e: Event) => Promise<void>;
}): Promise<void> {
  const { hitMaxTurns, deps, maxTurns, convergenceCap, configuredMax, emit } = args;
  // Turn-cap stops: main-session runs surface a recoverable error so the UI
  // isn't a silent idle. Sub-agents do NOT — they already got wind-down on
  // the last displayed turn; assessSubagentOutcome uses whatever conclusion
  // text was produced. Emitting an error here made parents treat soft
  // landings as failures ("Reached the sub-agent step budget").
  if (!hitMaxTurns || deps.isSubagent === true) return;
  // Distinguish which ceiling actually stopped the run so the guidance is
  // accurate: a user-set maxTurns is raised in config, whereas the
  // convergence backstop fired because the model kept calling tools even
  // after tools were disabled for wind-down.
  const stoppedByMaxTurns = Number.isFinite(maxTurns) && maxTurns <= convergenceCap;
  const cap = stoppedByMaxTurns ? (Number.isFinite(maxTurns) ? String(maxTurns) : String(configuredMax)) : String(convergenceCap);
  await emit(
    withRecoveryHint({
      type: "error",
      message: stoppedByMaxTurns
        ? `Reached maxTurns (${cap}): the model was still calling tools, so the run ` +
          `stopped before finishing. Send another message to continue the conversation, ` +
          `or raise/remove maxTurns in config for long tasks.`
        : `Reached the convergence limit (${cap} turns): the model kept calling tools ` +
          `instead of answering, so the run stopped. Send another message to continue, ` +
          `or raise/disable convergenceCap in config for genuinely long tasks.`,
      recoverable: true,
    }),
  );
}

/** Surface a recoverable error when spend or token budgets are exhausted. */
async function emitBudgetExhaustedError(budgetExceeded: "cost" | "tokens", deps: AgentDeps, emit: (e: Event) => Promise<void>): Promise<void> {
  // Budget exhaustion surfaces a recoverable error with the exact numbers:
  // the session is out of its contracted spend, and silence here reads as a
  // completed answer. Sub-agents report through their own budget channel —
  // the parent's tree cap already prices them.
  if (deps.isSubagent === true) return;
  await emit(
    withRecoveryHint({
      type: "error",
      message:
        budgetExceeded === "cost"
          ? `Session cost budget exhausted: cumulative spend reached the configured ` +
            `maxCostUSD. Send another message to continue (the meter keeps running), ` +
            `or raise the budget in config.`
          : `Session token budget exhausted: cumulative input+output reached the configured ` +
            `maxTokens. Send another message to continue (the meter keeps running), ` +
            `or raise the budget in config.`,
      recoverable: true,
    }),
  );
}

export async function runAgent(rawInput: AgentRunInput, deps: AgentDeps, factoryOpts?: AgentFactoryOptions): Promise<AgentRunResult> {
  const input: AgentRunInput = { ...rawInput };
  // Freeze the tool surface for the whole run: an MCP list_changed
  // landing mid-turn must not change what the model was offered nor what a
  // sealed call resolves to. The NEXT run picks up the new surface.
  if (typeof deps.tools?.snapshot === "function") {
    deps = { ...deps, tools: deps.tools.snapshot() };
  }
  const {
    maxTurns,
    maxCostUSD,
    maxTokens,
    configuredMax,
    convergenceCap,
    contextWindow,
    windDownAt,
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
    planStallTurns: PLAN_STALL_TURNS,
  } = resolveRunConfig(deps);
  const transcript = RunTranscriptState.init(rawInput.history);
  const doomLoop = new DoomLoopDetector(deps.dedupCache, deps.config.doomLoop);
  // Plan-progress tracking: if the model keeps calling tools but the plan
  // never advances (no step moves to completed/in_progress), it's spinning.
  // After PLAN_STALL_TURNS turns of no progress we surface a stall notice via
  // the live runtime_context (NOT as a fake user message — that pollutes the
  // persisted transcript and misleads anyone replaying the session).
  const progress: TurnProgressState = createInitialProgress();
  const emit = async (e: Event): Promise<void> => {
    // Stamp a wall-clock timestamp on content-bearing events (if not already
    // set) so UIs can show the real time of each message / tool call / result
    // — including after a replay, where the client-side receive time is wrong.
    if ((e.type === "message" || e.type === "tool_call" || e.type === "tool_result") && e.ts === undefined) {
      e.ts = Date.now();
    }
    transcript.append(e);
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
  let carry: StepCarry = createInitialCarry(transcript, input, deps);

  // Evidence for the auto-permission reviewer: the objective plus a rolling
  // summary of what the run has actually done. Computed lazily — most tool
  // calls never reach the classifier.
  const reviewEvidence = makeReviewEvidence(deps, transcript, () => carry);
  const userImages = await emitInitialUserMessage(input, emit);

  const totalUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUSD: 0,
  };
  const resumeLadder = new ResumeLadder();

  let hitMaxTurns = false;
  let budgetExceeded: "cost" | "tokens" | false = false;
  // Consecutive sendless re-turns for steering injection. Reset by any step
  // that does real work; capped inside runStep so a host whose peek/drain
  // disagree degrades to end-of-turn steering instead of spinning.
  let resteerStreak = 0;
  // Backoff and size-shrink state for failed attempts sealed after a tool started.
  const sealLadder = new SealState();
  // Static step configuration: everything resolveRunConfig computed plus the
  // wind-down thresholds.
  const stepCfg = buildStepCfg({
    agentMode,
    turnRetries,
    autoTrigger,
    contextWindow,
    hardBudget,
    policy,
    planStallTurns: PLAN_STALL_TURNS,
    windDownAt,
    remainingNudgeAt,
    maxTurns,
    noProgressSoft,
    noProgressStrong,
    noProgressLock,
    noExplorationSoft,
    noExplorationStrong,
    noExplorationLock,
    deps,
    factoryOpts,
  });
  for (let turn = 0; ; turn++) {
    const sealBackoffWaitMs = sealLadder.takeBackoffWaitMs();
    if (sealBackoffWaitMs > 0) await sleepUnlessAborted(sealBackoffWaitMs, deps.signal);
    if (deps.signal?.aborted) {
      break;
    }
    // Displayed stop cap is the execution cap. Wind-down may lock tools on
    // the last turn, but the run does not continue past the number the
    // status line shows.
    const hardCeiling = Math.min(maxTurns, Number.isFinite(windDownAt) ? windDownAt : Number.POSITIVE_INFINITY);
    if (turn >= hardCeiling) {
      hitMaxTurns = true;
      carry = patchCarry(carry, { reachedTurnBudget: true });
      break;
    }

    const budgetHit = await emitBudgetExceededIfNeeded({
      totalUsage,
      maxCostUSD,
      maxTokens,
      turn,
      emit,
    });
    if (budgetHit) {
      budgetExceeded = budgetHit;
      break;
    }

    stepCfg.resteerStreak = resteerStreak;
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
    carry = step.carry;
    if (step.kind === "resteer") {
      // The step abandoned itself after compression because steering landed
      // mid-preparation: nothing reached the provider, so the turn budget is
      // not spent — rewind the counter and let the turn-top drain inject the
      // correction into this turn's first actual send.
      resteerStreak += 1;
      turn -= 1;
      continue;
    }
    resteerStreak = 0;
    if (step.kind === "end") return step.result;
    if (step.kind === "break") break;
  }

  await emitTurnCapError({
    hitMaxTurns,
    deps,
    maxTurns,
    convergenceCap,
    configuredMax,
    emit,
  });
  if (budgetExceeded) {
    await emitBudgetExhaustedError(budgetExceeded, deps, emit);
  }
  // Intentional cancel (Stop): go idle quietly — do not emit an error row
  // ("Something went wrong" / AbortError). Follow-ups inject via steer;
  // the queue still drains from session.prompt's finally when a run ends.

  await emit({ type: "status", status: "idle" });
  return {
    events: [...transcript.evicted, ...transcript.produced],
    hadToolCalls: carry.sawToolCalls,
    finalText: "",
    reachedTurnBudget: carry.reachedTurnBudget,
    stopReason: deps.signal?.aborted
      ? "user_stop"
      : budgetExceeded === "cost"
        ? "cost_budget"
        : budgetExceeded === "tokens"
          ? "token_budget"
          : hitMaxTurns
            ? "turn_budget"
            : "completed",
  };
}
