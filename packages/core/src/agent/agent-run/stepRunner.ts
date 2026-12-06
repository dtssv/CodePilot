// Step runner (step machine, phase 4).
// One iteration of the agent loop as an explicit unit:
//
//   preamble   — steering drain, stall detection, wind-down decision
//   prepare    — send view, wire tools, live context, consistency check
//   stream     — provider attempts with retry/seal policy (streamAttempt)
//   seal       — assistant message + input spills persisted
//   exits      — early run-ending seals (stream error / user stop)
//   outcome    — continue / end / dispatch decision (stepOutcome)
//   dispatch   — tool execution for admitted calls (executeTurnTools)
//
// Loop-carried state travels in `StepCarry` — every cross-step mutation is a
// field write on that object, so the orchestrator loop in runAgent is left
// with only ceiling control and outcome dispatch.

import type { ProviderMessage } from "../../providers/types.js";
import { resolveWireModel } from "../../config/virtualModels.js";
import type { Event, ToolUseBlock } from "../../types.js";
import type { AgentDeps, AgentRunInput, AgentRunResult } from "../agent-types.js";
import type { AttributedPolicyVerdict, PolicyContext, StepOutcomeSummary, StepPolicy } from "../stepPolicy.js";
import { defaultStepPolicies } from "../stepPolicies.js";
import type { AgentMode } from "../../types.js";
import type { DoomLoopDetector } from "../doomLoop.js";
import { consistencyAssertEnabled, assertConsistency, assertNoAttemptLeak, assertNoForgedUserMessages } from "../consistency.js";
import { createExecLedger } from "./execLedger.js";
import { emitTokenEstimateIfNeeded } from "../agent-tools.js";
import type { ToolCallSnapshot, ToolScheduler } from "../toolScheduler.js";
import { buildLiveContext } from "../agent-convergence.js";
import { drainTurnSteering } from "./drainTurnSteering.js";
import { executeTurnTools, type TurnProgressFacts, type TurnProgressState } from "./executeTurnTools.js";
import type { SealLadder } from "./sealLadder.js";
import { runStreamAttempts } from "./streamAttempt.js";
import type { ResumeLadder } from "./resumePolicy.js";
import { buildAssistantSeal } from "./assistantSeal.js";
import { prepareTurnWire } from "./sendPreparation.js";
import { evaluateStepExits } from "./stepExits.js";
import { decideStepOutcome } from "./stepOutcome.js";
import { prepareSendView } from "./prepareSendView.js";

/** State carried across steps of one run. Mutated in place by runStep. */
export interface StepCarry {
  execLedger?: import("./execLedger.js").ExecLedger;
  transcript: import("./transcriptState.js").RunTranscriptState;
  input: AgentRunInput;
  lastInputTokens: number;
  pendingProviderResume: string | null;
  resumedText: string;
  interruptResumes: number;
  toolAvailabilityNoticeSig: string;
  sawToolCalls: boolean;
  reachedTurnBudget: boolean;
}

export type StepResult =
  | { kind: "continue" }
  | { kind: "break" }
  | { kind: "end"; result: AgentRunResult };

export interface StepContext {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  doomLoop: DoomLoopDetector;
  reviewEvidence: () => { goal?: string; recentActivity?: string };
  progress: TurnProgressState;
  sealLadder: SealLadder;
  resumeLadder: ResumeLadder;
  carry: StepCarry;
  turn: number;
  userImages: AgentRunInput["images"];
  totalUsage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  config: {
    agentMode: AgentMode;
    turnRetries: number;
    autoTrigger: number;
    contextWindow: number;
    hardBudget: number;
    policy: { calibrationRatio: number; hardTrimRatio: number; providerInputRatio: number };
    contextBudget: number | undefined;
    maxUnfoldedToolResults: number | undefined;
    foldStubMemo: AgentDeps["foldedToolResultStubs"];
    planStallTurns: number;
    windDownAt: number;
    remainingNudgeAt: number;
    maxTurns: number;
    subagentSynthesisBonus: boolean;
    subagentProfile?: "explore" | "plan" | "worker";
    isSubagent: boolean;
    noProgress: { soft: number; strong: number; lock: number };
    noExploration: { soft: number; strong: number; lock: number };
    policies: readonly StepPolicy[] | undefined;
    headless: boolean;
  };
}

export async function runStep(ctx: StepContext): Promise<StepResult> {
  const { deps, emit, emitAux, doomLoop, reviewEvidence, progress, sealLadder, resumeLadder, carry, turn } = ctx;
  const cfg = ctx.config;
  // Snapshot the plan-progress signature at the start of the turn so policy
  // accounting can tell whether this turn's tool calls advanced the plan.
  const planSigBefore = progress.planProgressSig;
  progress.rewordedSpin = false;

  // Drain queued steering. Genuine user input enters the transcript as a
  // user message (so the model acts on it immediately and it persists on
  // replay). Engine-generated notices do NOT: they ride in this turn's
  // runtime_context (see `systemSteerNotices`), so a system notice can never
  // impersonate user input.
  const steeringDrain = await drainTurnSteering(deps, emit);
  const systemSteerNotices = steeringDrain.notices;

  const policies = cfg.policies ?? defaultStepPolicies;
  const policyCtx: PolicyContext = { turn, progress, carry, config: cfg };
  const attributedVerdicts: AttributedPolicyVerdict[] = [];
  for (const policy of policies) {
    for (const verdict of policy.beforeSend?.(policyCtx) ?? []) {
      attributedVerdicts.push({ policy: policy.name, verdict });
      await emitAux({ type: "policy_verdict", turn, policy: policy.name, verdict: verdict.kind });
    }
  }

  let lockToolsThisTurn = false;
  let wrapUpTrailingUser: string | undefined;
  let budgetWarning = false;
  for (const { verdict } of attributedVerdicts) {
    if (verdict.budgetWarning === true) budgetWarning = true;
    if (verdict.kind === "notice") systemSteerNotices.push(verdict.text);
    else if (verdict.kind === "lockTools") lockToolsThisTurn = true;
    else wrapUpTrailingUser = verdict.text;
  }

  const runAfterStep = (
    kind: StepOutcomeSummary["kind"],
    result: AgentRunResult | undefined,
    facts?: TurnProgressFacts,
  ): void => {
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
    for (const policy of policies) policy.afterStep?.(policyCtx, outcome);
  };

  // Per-turn budget snapshot for the client status line (non-persisted). A
  // UI can show turn/ceiling and the stall streak; `warning` is set on the
  // turns at/after the "turns left" threshold so a status line can highlight
  // an imminent wind-down.
  await emitAux({
    type: "turn_budget",
    turn,
    windDownAt: Number.isFinite(cfg.windDownAt) ? cfg.windDownAt : null,
    maxTurns: Number.isFinite(cfg.maxTurns) ? cfg.maxTurns : null,
    stalledTurns: progress.turnsSinceNoProgress,
    ...(budgetWarning ? { warning: true } : {}),
  });

  await emit({ type: "status", status: "running" });

  const sendPrep = await prepareSendView({
    deps,
    history: carry.transcript.history,
    produced: carry.transcript.produced,
    userText: carry.input.userText,
    userImages: ctx.userImages,
    lastInputTokens: carry.lastInputTokens,
    pendingProviderResume: carry.pendingProviderResume,
    autoTrigger: cfg.autoTrigger,
    contextWindow: cfg.contextWindow,
    hardBudget: cfg.hardBudget,
    policy: cfg.policy,
    contextBudget: cfg.contextBudget,
    maxUnfoldedToolResults: cfg.maxUnfoldedToolResults,
    foldStubMemo: cfg.foldStubMemo,
    sealLadder,
  });
  if (sendPrep.compactedHistory) carry.transcript.applyCompaction(sendPrep.compactedHistory);
  carry.lastInputTokens = sendPrep.lastInputTokens;
  if (sendPrep.consumedPendingResume) carry.pendingProviderResume = null;
  const providerMessages = sendPrep.providerMessages;
  const providerOnlyTrailing = sendPrep.providerOnlyTrailing;
  const sendHardBudget = sendPrep.sendHardBudget;
  // The view actually sent to the provider this request: `providerMessages`
  // after an optional plugin context transform inside the stream attempt.
  // Hoisted so the cache-warm replay can capture the SAME messages streamed.
  let sendMessages: ProviderMessage[] = providerMessages;

  const wire = prepareTurnWire(deps, cfg.agentMode, carry.toolAvailabilityNoticeSig);
  if (deps.advertisedToolNames && deps.persistedToolSurface) {
    const union = [...deps.advertisedToolNames].sort();
    const persisted = deps.persistedToolSurface;
    const drifted =
      union.length !== persisted.size || union.some((n) => !persisted.has(n));
    if (drifted) {
      await emit({ type: "tool_surface", names: union });
      persisted.clear();
      for (const n of union) persisted.add(n);
    }
  }
  const providerTools = wire.providerTools;
  const freshNotices = wire.notices;
  carry.toolAvailabilityNoticeSig = wire.noticeSig;
  const liveContext = buildLiveContext(
    [...carry.transcript.history, ...carry.transcript.produced],
    carry.transcript.produced,
    {
      systemNotices: [...systemSteerNotices, ...freshNotices],
      relevantMemories: deps.relevantMemories,
    },
  );

  // Consistency assertion: verify the non-folded provider message tail matches
  // the persisted event log. Triggers: `consistencyCheck` config (warn/throw)
  // and `CODEPILOT_ASSERT_CONSISTENCY=1` (forces throw). The trailing
  // provider-only resume nudge is excluded — it's deliberately not in the log.
  const consistencyView = providerOnlyTrailing > 0
    ? providerMessages.slice(0, providerMessages.length - providerOnlyTrailing)
    : providerMessages;
  if (consistencyAssertEnabled() || (deps.config.consistencyCheck ?? "warn") === "throw") {
    const allEvents = [...carry.transcript.history, ...carry.transcript.produced];
    assertConsistency(consistencyView, allEvents, 8);
    assertNoAttemptLeak(allEvents);
    assertNoForgedUserMessages(allEvents);
  } else if ((deps.config.consistencyCheck ?? "warn") === "warn") {
    try {
      assertConsistency(consistencyView, [...carry.transcript.history, ...carry.transcript.produced], 8);
    } catch (err) {
      await emitAux({
        type: "error",
        message: `consistency check: provider messages diverge from the event log — ${(err as Error).message}`,
        recoverable: true,
      });
    }
  }

  // Stream-overlapping tool scheduler: read/network start on admit; writes
  // wait until awaitAll after the assistant message is sealed.
  let toolScheduler: ToolScheduler | null = null;
  const discardScheduler = async (waitForInFlight = false): Promise<void> => {
    const prev = toolScheduler;
    toolScheduler = null;
    if (!prev) return;
    prev.discard();
    if (waitForInFlight && prev.pending > 0) {
      await prev.awaitAll().catch(() => undefined);
    }
  };
  const execLedger = ctx.carry.execLedger ?? (ctx.carry.execLedger = createExecLedger());
  const attemptOutcome = await runStreamAttempts({
    execLedger,
    deps,
    emit,
    emitAux,
    doomLoop,
    reviewEvidence,
    agentMode: cfg.agentMode,
    turnRetries: cfg.turnRetries,
    turn,
    transcript: carry.transcript,
    userText: carry.input.userText,
    providerMessages,
    sendMessages,
    userImages: ctx.userImages,
    contextBudget: cfg.contextBudget,
    sendHardBudget,
    maxUnfoldedToolResults: cfg.maxUnfoldedToolResults,
    foldStubMemo: cfg.foldStubMemo,
    providerTools,
    liveContext,
    lockToolsThisTurn,
    wrapUpTrailingUser,
    systemNoticeIds: steeringDrain.durableSystemNoticeIds,
    sealLadder,
    interruptResumes: carry.interruptResumes,
    pendingProviderResume: carry.pendingProviderResume,
    lastInputTokens: carry.lastInputTokens,
    totalUsage: ctx.totalUsage,
  });
  sendMessages = attemptOutcome.sendMessages;
  carry.lastInputTokens = attemptOutcome.lastInputTokens;
  carry.interruptResumes = attemptOutcome.interruptResumes;
  carry.pendingProviderResume = attemptOutcome.pendingProviderResume;
  const messageId = attemptOutcome.messageId;
  const assistantText = attemptOutcome.assistantText;
  const assistantReasoning = attemptOutcome.assistantReasoning;
  const sealedReasoning = attemptOutcome.sealedReasoning;
  const toolCalls: ToolUseBlock[] = attemptOutcome.toolCalls;
  const sawError = attemptOutcome.sawError;
  const finishReason = attemptOutcome.finishReason;
  const interruptedForResume = attemptOutcome.interruptedForResume;
  const steeredMidStream = attemptOutcome.steeredMidStream;
  const sealedFatalError = attemptOutcome.sealedFatalError;
  const abortedAtSeal: ToolCallSnapshot[] | null = attemptOutcome.abortedAtSeal;
  toolScheduler = attemptOutcome.toolScheduler;

  const assistantSeal = await buildAssistantSeal({
    messageId,
    model: resolveWireModel(deps.config, deps.provider.defaultModel),
    sealedReasoning,
    assistantReasoning,
    assistantText,
    toolCalls,
    writeArtifact: (body, hint) => deps.artifacts.write(body, hint),
  });
  const assistantMessage = assistantSeal.message;
  const inputSpills = assistantSeal.spills;
  await emit(assistantMessage);
  for (const spill of inputSpills) {
    await emit({
      type: "content_replacement",
      ownerId: spill.toolCallId,
      target: "tool_call_input",
      artifactRef: spill.artifactRef,
      bytes: spill.bytes,
      tool: spill.name,
    });
  }

  const stepExit = await evaluateStepExits({
    deps,
    emit,
    sawError,
    toolCalls,
    toolScheduler,
    abortedAtSeal,
    produced: carry.transcript.produced,
    sawToolCalls: carry.sawToolCalls,
    assistantText,
    reachedTurnBudget: carry.reachedTurnBudget,
  });
  if (stepExit) {
    runAfterStep("end", stepExit.result);
    return { kind: "end", result: stepExit.result };
  }

  // Fire the token-estimate hook so the session layer can decide
  // whether to compact or write a checkpoint. We do this in addition
  // to the per-prompt postlude so very long single-prompt runs (many
  // tool calls within one user message) can still react.
  emitTokenEstimateIfNeeded(deps, carry.transcript.history, carry.transcript.produced, turn);

  const stepOutcome = await decideStepOutcome({
    deps,
    emit,
    resumeLadder,
    interruptedForResume,
    steeredMidStream,
    finishReason,
    sawError,
    toolCalls,
    toolScheduler,
    discardScheduler,
    assistantText,
    resumedText: carry.resumedText,
    history: carry.input.history,
    produced: carry.transcript.produced,
    sawToolCalls: carry.sawToolCalls,
    lockToolsThisTurn,
    reachedTurnBudget: carry.reachedTurnBudget,
    lastInputTokens: carry.lastInputTokens,
    sendMessages,
    providerTools,
    liveContext,
    wrapUpTrailingUser,
  });
  if (stepOutcome.kind === "end") {
    runAfterStep("end", stepOutcome.result);
    return { kind: "end", result: stepOutcome.result };
  }
  if (stepOutcome.kind === "continue") {
    if (stepOutcome.resumedTextAppend) carry.resumedText += stepOutcome.resumedTextAppend;
    if (stepOutcome.pendingProviderResume !== undefined) carry.pendingProviderResume = stepOutcome.pendingProviderResume;
    runAfterStep("continue", undefined);
    return { kind: "continue" };
  }
  const truncated = stepOutcome.truncated;
  carry.resumedText = "";
  carry.sawToolCalls = true;

  const execution = await executeTurnTools({
    execLedger,
    deps,
    emit,
    emitAux,
    doomLoop,
    reviewEvidence,
    agentMode: cfg.agentMode,
    toolScheduler,
    toolCalls,
    truncated,
    assistantText,
    planSigBefore,
    progress,
  });

  const outcomeKind = execution.abortedByPermission || sealedFatalError ? "break" : "continue";
  runAfterStep(outcomeKind, undefined, execution.progressFacts);

  // "Deny & stop" ends the prompt cleanly after this turn's results are
  // recorded — like a user Stop, but the session is not cleared.
  if (execution.abortedByPermission) return { kind: "break" };
  // A non-retryable provider error sealed by retryGate: the started tools'
  // results are now recorded; surface the error and stop.
  if (sealedFatalError) {
    await emit({ type: "error", message: sealedFatalError, recoverable: true });
    return { kind: "break" };
  }
  return { kind: "continue" };
}
