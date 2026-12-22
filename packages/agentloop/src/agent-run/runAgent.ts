// Main agent loop: stream from ChatProvider, tools, convergence, resume.

import { randomUUID } from "node:crypto";
import type { Event } from "@codepilot/contracts/events.js";
import { summarizeToolActivityForReview, type ReviewEvidence } from "@codepilot/permissions/permissionClassifier.js";
import { buildTranscriptEvidence } from "@codepilot/permissions/reviewEvidence.js";
import { redactForTranscript } from "../redaction.js";
import { DoomLoopDetector } from "@codepilot/agentkernel/doomLoop.js";
import {
  sleepUnlessAborted,
} from "../agent-resume.js";
import type { AgentDeps, AgentRunInput, AgentRunResult } from "@codepilot/agentkernel/types.js";
import type { AgentFactoryOptions } from "../agent.js";
import { resolveRunConfig } from "./runConfig.js";
import {
  type TurnProgressState,
} from "./executeTurnTools.js";
import { SealLadder } from "./sealLadder.js";
import { ResumeLadder } from "./resumePolicy.js";
import { patchCarry, runStep, type StepCarry } from "./stepRunner.js";
import { RunTranscriptState } from "./transcriptState.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

export async function runAgent(
  rawInput: AgentRunInput,
  deps: AgentDeps,
  factoryOpts?: AgentFactoryOptions,
): Promise<AgentRunResult> {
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
    foldStubMemo,
    planStallTurns: PLAN_STALL_TURNS,
  } = resolveRunConfig(deps);
  const transcript = RunTranscriptState.init(rawInput.history);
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
    rewordedSpin: false,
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
  let carry: StepCarry = {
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

 // Evidence for the auto-permission reviewer: the objective plus a rolling
 // summary of what the run has actually done. Computed lazily — most tool
 // calls never reach the classifier.
  const reviewEvidence = (): ReviewEvidence => {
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

  const totalUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0 };
  const resumeLadder = new ResumeLadder();

  let hitMaxTurns = false;
  let budgetExceeded: "cost" | "tokens" | false = false;
  // Consecutive sendless re-turns for steering injection. Reset by any step
  // that does real work; capped inside runStep so a host whose peek/drain
  // disagree degrades to end-of-turn steering instead of spinning.
  let resteerStreak = 0;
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
    foldStubMemo,
    planStallTurns: PLAN_STALL_TURNS,
    windDownAt,
    remainingNudgeAt,
    maxTurns,
    subagentSynthesisBonus: false,
    resteerStreak: 0,
    subagentProfile: deps.subagentProfile,
    isSubagent: deps.isSubagent === true,
    noProgress: { soft: noProgressSoft, strong: noProgressStrong, lock: noProgressLock },
    noExploration: { soft: noExplorationSoft, strong: noExplorationStrong, lock: noExplorationLock },
    policies: factoryOpts?.policies,
    headless: factoryOpts?.headless === true,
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
        carry = patchCarry(carry, { reachedTurnBudget: true });
      } else {
        hitMaxTurns = true;
        carry = patchCarry(carry, { reachedTurnBudget: true });
        break;
      }
    }

    // Cost/token budget gate, checked at the turn boundary BEFORE spending
    // another request: the cumulative ledger already reflects every completed
    // turn, so a breach here means the next turn would exceed the contracted
    // budget. Ends the run with a persisted audit frame — never silent.
    const observedCost = totalUsage.costUSD ?? 0;
    const observedTokens = totalUsage.input + totalUsage.output;
    const costHit = observedCost >= maxCostUSD;
    const tokensHit = observedTokens >= maxTokens;
    if ((costHit || tokensHit) && turn > 0) {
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
      budgetExceeded = which;
      break;
    }

    stepCfg.subagentSynthesisBonus = subagentSynthesisBonus;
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
    await emit(withRecoveryHint({
      type: "error",
      message: stoppedByMaxTurns
        ? `Reached maxTurns (${cap}): the model was still calling tools, so the run ` +
          `stopped before finishing. Send another message to continue the conversation, ` +
          `or raise/remove maxTurns in config for long tasks.`
        : `Reached the convergence limit (${cap} turns): the model kept calling tools ` +
          `instead of answering, so the run stopped. Send another message to continue, ` +
          `or raise/disable convergenceCap in config for genuinely long tasks.`,
      recoverable: true,
    }));
  }
  // Budget exhaustion surfaces a recoverable error with the exact numbers:
  // the session is out of its contracted spend, and silence here reads as a
  // completed answer. Sub-agents report through their own budget channel —
  // the parent's tree cap already prices them.
  if (budgetExceeded && deps.isSubagent !== true) {
    await emit(withRecoveryHint({
      type: "error",
      message: budgetExceeded === "cost"
        ? `Session cost budget exhausted: cumulative spend reached the configured ` +
          `maxCostUSD. Send another message to continue (the meter keeps running), ` +
          `or raise the budget in config.`
        : `Session token budget exhausted: cumulative input+output reached the configured ` +
          `maxTokens. Send another message to continue (the meter keeps running), ` +
          `or raise the budget in config.`,
      recoverable: true,
    }));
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
  };
}
