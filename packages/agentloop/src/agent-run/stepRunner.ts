// Step runner.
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

import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import { boundWireModel } from "../providerCall.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentDeps, AgentRunInput, AgentRunResult } from "@codepilot/agentkernel/types.js";
import type { StepPolicy } from "../stepPolicy.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { DoomLoopDetector } from "@codepilot/agentkernel/doomLoop.js";
import { consistencyAssertEnabled } from "../consistency.js";
import { createExecLedger } from "./execLedger.js";
import { emitTokenEstimateIfNeeded } from "../agent-tools.js";
import type { ToolCallSnapshot, ToolScheduler } from "../toolScheduler.js";
import { buildLiveContext } from "../agent-convergence.js";
import { executeTurnTools, type TurnProgressState } from "./executeTurnTools.js";
import { InputPrepermission } from "./inputPrepermission.js";
import type { SealLadder } from "./sealLadder.js";
import { runStreamAttempts } from "./streamAttempt.js";
import type { ResumeLadder } from "./resumePolicy.js";
import { buildAssistantSeal } from "./assistantSeal.js";
import { prepareTurnWire } from "./sendPreparation.js";
import { evaluateStepExits } from "./stepExits.js";
import { decideStepOutcome } from "./stepOutcome.js";
import { prepareSendView } from "./prepareSendView.js";
import { evaluatePreSendGate, makeStepOutcomeReporter } from "./preSendGate.js";
import { emitToolSurfaceIfDrifted, emitTurnBudget } from "./stepEmit.js";
import { runConsistencyGate } from "../consistency.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

/** State carried across steps of one run. Fields are readonly: cross-step
 * changes flow exclusively through {@link patchCarry}, so every mutation is
 * an explicit, greppable, auditable event rather than a silent in-place
 * write. The transcript and execLedger objects are stable identities — the
 * transcript is its own state machine with internal semantics; what the
 * carry tracks immutably is WHICH object holds that state. */
export interface StepCarry {
  readonly execLedger?: import("./execLedger.js").ExecLedger;
  readonly transcript: import("./transcriptState.js").RunTranscriptState;
  readonly input: AgentRunInput;
  readonly lastInputTokens: number;
  readonly pendingProviderResume: string | null;
  readonly resumedText: string;
  readonly interruptResumes: number;
  /** Reasoning-control override active while recovering from output starvation. */
  readonly disableReasoningForOutputRecovery: boolean;
  /** Whether this run already used its bounded output-starvation recovery. */
  readonly outputBudgetRecoveryUsed: boolean;
  readonly toolAvailabilityNoticeSig: string;
  readonly sawToolCalls: boolean;
  readonly reachedTurnBudget: boolean;
}

/** The single sanctioned mutation channel for a StepCarry: returns the next
 * carry with the patch applied. Direct field assignment is a compile error
 * on the readonly interface — evolving a carry is impossible except through
 * here, which is the point: every cross-step state transition names itself. */
export function patchCarry(carry: StepCarry, patch: Partial<StepCarry>): StepCarry {
  return { ...carry, ...patch };
}

type StepResult =
  | { kind: "continue"; carry: StepCarry }
  | { kind: "break"; carry: StepCarry }
  | { kind: "resteer"; carry: StepCarry }
  | { kind: "end"; result: AgentRunResult; carry: StepCarry };

/** Consecutive resteers are capped: a host whose peek/drain disagree (peek
 * forever true, drain forever empty) must degrade to the pre-checkpoint
 * behavior — the steer waits for the end-of-turn machinery — instead of
 * burning CPU in a sendless loop. Legitimate steering can never hit the cap:
 * the turn-top drain consumes the mailbox, so each resteer makes durable
 * forward progress. */
const MAX_CONSECUTIVE_RESTEERS = 8;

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
  totalUsage: { input: number; output: number; cacheRead: number; cacheWrite: number; costUSD?: number };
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
    resteerStreak?: number;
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
  const { deps, emit, emitAux, doomLoop, reviewEvidence, progress, sealLadder, resumeLadder, turn } = ctx;
  // The evolving carry: every mutation is a patchCarry reassignment of this
  // binding, and the final value travels back to the orchestrator in the
  // StepResult. Reads below always see the current step's state.
  let carry = ctx.carry;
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
  const preSend = await evaluatePreSendGate({ deps, emit, emitAux, turn, progress, carry, cfg });

  const runAfterStep = makeStepOutcomeReporter(
    preSend.policies, preSend.policyCtx, planSigBefore, progress, preSend.attributedVerdicts,
  );

  // Per-turn budget snapshot for the client status line (non-persisted). A
  // UI can show turn/ceiling and the stall streak; `warning` is set on the
  // turns at/after the "turns left" threshold so a status line can highlight
  // an imminent wind-down.
  await emitTurnBudget(emitAux, turn, cfg, progress, preSend.budgetWarning);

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
  carry = patchCarry(carry, { lastInputTokens: sendPrep.lastInputTokens });
  if (sendPrep.consumedPendingResume) carry = patchCarry(carry, { pendingProviderResume: null });

  // Post-compression steering re-checkpoint: prepareSendView can spend seconds
  // inside a summarization roundtrip, and steering that landed during it must
  // not wait a whole extra provider roundtrip for the next turn-top drain.
  // Abandon the turn BEFORE any provider byte streams; the orchestrator
  // re-runs it (without spending turn budget) and the drain injects the
  // correction into the very first send. Compaction is already applied to the
  // carry, write-ahead events are durable, and nothing after this point has
  // side effects beyond cheap CPU — so the re-run is clean and inexpensive.
  if (
    deps.peekSteering?.() === true &&
    (cfg.resteerStreak ?? 0) < MAX_CONSECUTIVE_RESTEERS
  ) {
    return { kind: "resteer", carry };
  }
  const providerMessages = sendPrep.providerMessages;
  const providerOnlyTrailing = sendPrep.providerOnlyTrailing;
  const sendHardBudget = sendPrep.sendHardBudget;
  // The view actually sent to the provider this request: `providerMessages`
  // after an optional plugin context transform inside the stream attempt.
  // Hoisted so the cache-warm replay can capture the SAME messages streamed.
  let sendMessages: ProviderMessage[] = providerMessages;

  const wire = prepareTurnWire(deps, cfg.agentMode, carry.toolAvailabilityNoticeSig);
  await emitToolSurfaceIfDrifted(deps.advertisedToolNames, deps.persistedToolSurface, emit);
  const providerTools = wire.providerTools;
  const freshNotices = wire.notices;
  carry = patchCarry(carry, { toolAvailabilityNoticeSig: wire.noticeSig });
  const liveContext = buildLiveContext(
    [...carry.transcript.history, ...carry.transcript.produced],
    carry.transcript.produced,
    {
      systemNotices: [...preSend.systemSteerNotices, ...freshNotices],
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
  await runConsistencyGate({
    view: consistencyView,
    events: [...carry.transcript.history, ...carry.transcript.produced],
    mode: deps.config.consistencyCheck ?? "warn",
    forceThrow: consistencyAssertEnabled(),
    emitAux,
  });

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
  if (!carry.execLedger) carry = patchCarry(carry, { execLedger: createExecLedger() });
  const execLedger = carry.execLedger;
  // One registry per step: the stream feeds it path fragments as they close,
  // and the post-seal batch preflight adopts whatever it resolved. Entries
  // for calls a retry discarded simply go unclaimed.
  const inputPrepermission = new InputPrepermission({
    deps,
    emit,
    agentMode: cfg.agentMode,
    reviewEvidence,
  });
  const attemptOutcome = await runStreamAttempts({
    execLedger,
    inputPrepermission,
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
    lockToolsThisTurn: preSend.lockToolsThisTurn,
    wrapUpTrailingUser: preSend.wrapUpTrailingUser,
    disableReasoning: carry.disableReasoningForOutputRecovery,
    systemNoticeIds: preSend.steeringDrain.durableSystemNoticeIds,
    sealLadder,
    interruptResumes: carry.interruptResumes,
    pendingProviderResume: carry.pendingProviderResume,
    providerOnlyTrailingCount: providerOnlyTrailing,
    lastInputTokens: carry.lastInputTokens,
    totalUsage: ctx.totalUsage,
  });
  sendMessages = attemptOutcome.sendMessages;
  carry = patchCarry(carry, {
    lastInputTokens: attemptOutcome.lastInputTokens,
    interruptResumes: attemptOutcome.interruptResumes,
    pendingProviderResume: attemptOutcome.pendingProviderResume,
    disableReasoningForOutputRecovery: carry.disableReasoningForOutputRecovery &&
      (attemptOutcome.finishReason === "length" || attemptOutcome.finishReason === "max_tokens"),
  });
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
    model: boundWireModel(deps, deps.provider),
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
    runAfterStep(carry, "end", stepExit.result);
    return { kind: "end", result: stepExit.result, carry };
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
    outputBudgetRecoveryUsed: carry.outputBudgetRecoveryUsed,
    history: carry.input.history,
    produced: carry.transcript.produced,
    sawToolCalls: carry.sawToolCalls,
    lockToolsThisTurn: preSend.lockToolsThisTurn,
    reachedTurnBudget: carry.reachedTurnBudget,
    lastInputTokens: carry.lastInputTokens,
    sendMessages,
    providerTools,
    liveContext,
    wrapUpTrailingUser: preSend.wrapUpTrailingUser,
  });
  if (stepOutcome.kind === "end") {
    runAfterStep(carry, "end", stepOutcome.result);
    return { kind: "end", result: stepOutcome.result, carry };
  }
  if (stepOutcome.kind === "continue") {
    if (stepOutcome.resumedTextAppend) carry = patchCarry(carry, { resumedText: carry.resumedText + stepOutcome.resumedTextAppend });
    if (stepOutcome.pendingProviderResume !== undefined) carry = patchCarry(carry, { pendingProviderResume: stepOutcome.pendingProviderResume });
    if (stepOutcome.disableReasoningForOutputRecovery !== undefined) {
      carry = patchCarry(carry, { disableReasoningForOutputRecovery: stepOutcome.disableReasoningForOutputRecovery });
    }
    if (stepOutcome.outputBudgetRecoveryUsed !== undefined) {
      carry = patchCarry(carry, { outputBudgetRecoveryUsed: stepOutcome.outputBudgetRecoveryUsed });
    }
    runAfterStep(carry, "continue", undefined);
    return { kind: "continue", carry };
  }
  const truncated = stepOutcome.truncated;
  carry = patchCarry(carry, { resumedText: "", sawToolCalls: true });

  const execution = await executeTurnTools({
    execLedger,
    inputPrepermission,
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
  runAfterStep(carry, outcomeKind, undefined, execution.progressFacts);

  // "Deny & stop" ends the prompt cleanly after this turn's results are
  // recorded — like a user Stop, but the session is not cleared.
  if (execution.abortedByPermission) return { kind: "break", carry };
  // A non-retryable provider error sealed by retryGate: the started tools'
  // results are now recorded; surface the error and stop.
  if (sealedFatalError) {
    await emit(withRecoveryHint({ type: "error", message: sealedFatalError, recoverable: true }));
    return { kind: "break", carry };
  }
  return { kind: "continue", carry };
}
