// Provider stream attempts: streaming, retry regeneration, and retryGate sealing.

import { randomUUID } from "node:crypto";
import type { ImageAttachment, ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { ProviderFailureKind, ProviderMessage, ProviderToolDef } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { ReviewEvidence } from "@codepilot/permissions/permissionClassifier.js";
import { isUnsupportedContextManagementError } from "@codepilot/contracts/provider.js";
import { classifyProviderFailure } from "@codepilot/providers/transientError.js";
import { type BoundProviderProvenance, boundProviderProvenance } from "../providerCall.js";

export { isInvalidThinkingSignatureError } from "@codepilot/providers/failure.js";

import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import type { DoomLoopDetector } from "@codepilot/kernel/doomLoop.js";
import { INTERRUPT_RESUME } from "../agentResume.js";
import { measureProviderMedia } from "../mediaLimit.js";
import { type RetryGateDecision, retryGate, type ToolCallSnapshot, ToolScheduler } from "../toolScheduler.js";
import { makeAttemptEmitter } from "./attemptEvents.js";
import { createAttemptRegenerationPreparer } from "./attemptRegeneration.js";
import { executeRegenerationRetry, prepareInterruptResume } from "./attemptRetry.js";
import { createAttemptScheduler } from "./attemptScheduler.js";
import { discardAttemptScheduler, executeSeal, executeUserAbort, isDiscardedPartialEvent } from "./attemptSealing.js";
import type { InputPrepermission } from "./inputPrepermission.js";
import { executeSizeRecovery, type SizeRecoveryState } from "./sizeRecovery.js";
import { decideFailedAttempt, type FailedAttemptDecision, type FailedAttemptInput, type SealState, TURN_ERROR_HOOK_EXTRA_RETRIES } from "./stepDecision.js";
import { type SealedReasoning, streamProviderTurn } from "./streamTurn.js";

export type { SealedReasoning } from "./streamTurn.js";

interface StreamAttemptParams {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  doomLoop: DoomLoopDetector;
  reviewEvidence: () => ReviewEvidence;
  agentMode: AgentMode;
  turnRetries: number;
  turn: number;
  transcript: import("./transcriptState.js").RunTranscriptState;
  userText: string;
  providerMessages: ProviderMessage[];
  sendMessages: ProviderMessage[];
  userImages?: ImageAttachment[] | undefined;
  sendHardBudget: number;
  providerTools: ProviderToolDef[];
  liveContext: string;
  lockToolsThisTurn: boolean;
  wrapUpTrailingUser?: string | undefined;
  disableReasoning?: boolean | undefined;
  /** Durable system notices included in liveContext; carried into each request
   * timing row so only a successful provider request acknowledges delivery. */
  systemNoticeIds?: readonly string[] | undefined;
  sealLadder: SealState;
  inputPrepermission?: InputPrepermission | undefined;
  execLedger?: import("./execLedger.js").ExecLedger | undefined;
  interruptResumes: number;
  pendingProviderResume: string | null;
  providerOnlyTrailingCount: number;
  lastInputTokens: number;
  totalUsage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

interface StreamAttemptResult {
  sendMessages: ProviderMessage[];
  lastInputTokens: number;
  interruptResumes: number;
  pendingProviderResume: string | null;
  messageId: string;
  assistantText: string[];
  assistantReasoning: string[];
  sealedReasoning: SealedReasoning[];
  toolCalls: ToolUseBlock[];
  sawError: string | null;
  finishReason: string;
  interruptedForResume: boolean;
  steeredMidStream: boolean;
  sealedFatalError: string | null;
  abortedAtSeal: ToolCallSnapshot[] | null;
  toolScheduler: ToolScheduler | null;
  provenance: BoundProviderProvenance;
}

type StreamedTurn = Awaited<ReturnType<typeof streamProviderTurn>>;
type AttemptEmitter = ReturnType<typeof makeAttemptEmitter>;
type RegenerateGate = Extract<RetryGateDecision, { kind: "regenerate" }>;

interface FailedAttemptRecoveryPrep {
  dropDiscardedPartial: () => void;
  sizeDecision: FailedAttemptDecision;
  decisionInput: FailedAttemptInput;
  regeneratedSize: ProviderMessage[] | undefined;
  reasoningStripped: boolean;
  payloadAttempt: number;
  overflowAttempt: number;
  mediaAttempt: number;
  overflowCompacted: boolean;
}

/** Prepare regeneration for a failed attempt and run the size/validity
 * recovery path when the decision table selects it. */
async function prepareFailedAttemptRecovery(args: {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  emitAttempt: AttemptEmitter;
  transcript: import("./transcriptState.js").RunTranscriptState;
  userText: string;
  userImages?: ImageAttachment[] | undefined;
  messageId: string;
  streamed: StreamedTurn;
  gate: RegenerateGate;
  toolCalls: ToolUseBlock[];
  assistantText: string[];
  attempt: number;
  turnRetries: number;
  failureKind: ProviderFailureKind;
  sawError: string;
  retryAfterMs?: number | undefined;
  sendHardBudget: number;
  interruptResumes: number;
  reasoningStripped: boolean;
  payloadAttempt: number;
  overflowAttempt: number;
  mediaAttempt: number;
  overflowCompacted: boolean;
  discardScheduler: (waitForInFlight?: boolean) => Promise<void>;
}): Promise<FailedAttemptRecoveryPrep> {
  const {
    deps,
    emit,
    emitAux,
    emitAttempt,
    transcript,
    userText,
    userImages,
    messageId,
    streamed,
    gate,
    toolCalls,
    assistantText,
    attempt,
    turnRetries,
    failureKind,
    sawError,
    retryAfterMs,
    sendHardBudget,
    interruptResumes,
    discardScheduler,
  } = args;
  let reasoningStripped = args.reasoningStripped;
  let payloadAttempt = args.payloadAttempt;
  let overflowAttempt = args.overflowAttempt;
  let mediaAttempt = args.mediaAttempt;
  let overflowCompacted = args.overflowCompacted;

  // Helper: drop THIS attempt's discarded partial output (only reached when
  // retryGate allowed regeneration, i.e. no tool of the attempt started).
  const dropDiscardedPartial = (): void => {
    transcript.dropProduced((e) => isDiscardedPartialEvent(e, messageId, streamed.callIds));
  };

  // A regenerated attempt is deliberately absent from the model-visible
  // transcript, but the already-persisted streamed tool_call rows still
  // need a durable terminal fact. Canonical lifecycle rows carry that fact
  // without reintroducing the discarded call into the model context.
  const prepareRegeneration = createAttemptRegenerationPreparer({
    deps,
    emit,
    toolCallIds: gate.discardToolCallIds,
    toolCalls,
    discardScheduler: () => discardScheduler(true),
    dropDiscardedPartial,
    transcript,
    userText,
    ...(userImages ? { userImages } : {}),
  });

  // Size/validity recovery and retry policy share one decision table.
  const sizeState: SizeRecoveryState = {
    reasoningStripped,
    payloadAttempt,
    overflowAttempt,
    mediaAttempt,
    overflowCompacted,
  };
  const decisionInput: FailedAttemptInput = {
    failureKind,
    errorMessage: sawError ?? "",
    startedToolCount: 0,
    streamedToolCallCount: streamed.callIds.size,
    partialText: assistantText.join(""),
    attempt,
    turnRetries,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    interruptResumes,
    consecutiveSeals: 0,
    shrinkCount: 0,
    payloadAttempt,
    overflowAttempt,
    mediaAttempt,
    reasoningStripped,
    emergencyCompactionEnabled: deps.config.emergencyCompactOnOverflow !== false,
    compactNowAvailable: deps.compactNow !== undefined,
    overflowCompacted,
    skipSizeRecovery: false,
  };
  const sizeDecision = decideFailedAttempt(decisionInput);
  const regeneratedSize =
    sizeDecision.kind === "strip-reasoning" || sizeDecision.kind === "size"
      ? await executeSizeRecovery({
          failureKind,
          sawError,
          state: sizeState,
          prepareRegeneration,
          sendHardBudget,
          emitAux,
          emitAttempt,
          attempt,
          turnRetries,
          emergencyCompactionEnabled: deps.config.emergencyCompactOnOverflow !== false,
          compactNow: deps.compactNow,
          mediaLimits: deps.mediaLimits,
          sentMedia: measureProviderMedia(streamed.sendMessages),
          transcript,
          decision: sizeDecision,
        })
      : undefined;
  reasoningStripped = sizeState.reasoningStripped;
  payloadAttempt = sizeState.payloadAttempt;
  overflowAttempt = sizeState.overflowAttempt;
  mediaAttempt = sizeState.mediaAttempt;
  overflowCompacted = sizeState.overflowCompacted;
  if (regeneratedSize) {
    return {
      dropDiscardedPartial,
      sizeDecision,
      decisionInput,
      regeneratedSize,
      reasoningStripped,
      payloadAttempt,
      overflowAttempt,
      mediaAttempt,
      overflowCompacted,
    };
  }
  decisionInput.payloadAttempt = payloadAttempt;
  decisionInput.overflowAttempt = overflowAttempt;
  decisionInput.mediaAttempt = mediaAttempt;
  decisionInput.reasoningStripped = reasoningStripped;
  decisionInput.overflowCompacted = overflowCompacted;
  if (sizeDecision.kind === "strip-reasoning" || sizeDecision.kind === "size") {
    decisionInput.skipSizeRecovery = true;
  }
  return {
    dropDiscardedPartial,
    sizeDecision,
    decisionInput,
    regeneratedSize,
    reasoningStripped,
    payloadAttempt,
    overflowAttempt,
    mediaAttempt,
    overflowCompacted,
  };
}

/** Apply TurnError hook adjudication on top of the kernel recovery decision. */
async function adjudicateTurnErrorRecovery(args: {
  deps: AgentDeps;
  failureKind: ProviderFailureKind;
  sawError: string;
  attempt: number;
  turnRetries: number;
  kernelRecovery: FailedAttemptDecision;
  decisionInput: FailedAttemptInput;
}): Promise<FailedAttemptDecision> {
  const { deps, failureKind, sawError, attempt, turnRetries, kernelRecovery, decisionInput } = args;
  let recovery = kernelRecovery;
  // TurnError adjudication: hooks may tighten retry to end or loosen end
  // to retry. Content-policy ends stay final; hook-extended retries stop
  // at the hard ceiling.
  if (deps.hooks) {
    const kernelEnded = kernelRecovery.kind === "end";
    const adjudicated = await deps.hooks
      .runTurnError({
        event: "TurnError",
        failureKind,
        error: (sawError ?? "").slice(0, 500),
        attempt,
        turnRetries,
        kernelDecision: kernelEnded ? "end" : "retry",
        kernelDelayMs: kernelEnded || !("delayMs" in kernelRecovery) ? 0 : kernelRecovery.delayMs,
        cwd: deps.cwd,
      })
      .catch(() => undefined);
    if (adjudicated) {
      if (adjudicated.decision === "retry" && kernelEnded) {
        if (failureKind === "content_policy" || (recovery.kind === "end" && recovery.stopReason === "certificate")) {
          deps.hooks.onWarning?.(
            `TurnError chain retried a non-retryable ${failureKind === "content_policy" ? "content_policy" : "certificate"} failure — refused`,
          );
        } else if (attempt >= turnRetries + TURN_ERROR_HOOK_EXTRA_RETRIES) {
          deps.hooks.onWarning?.(`TurnError chain retry refused at the hard retry ceiling (attempt ${attempt})`);
        }
      }
      recovery = decideFailedAttempt({
        ...decisionInput,
        hook: { decision: adjudicated.decision, delayMs: adjudicated.delayMs },
      });
    }
  }
  return recovery;
}

type FailedAttemptCompletion =
  | { action: "break"; interruptResumes: number }
  | { action: "interrupted"; interruptResumes: number }
  | { action: "retry"; interruptResumes: number };

/** Execute the terminal or retry branch selected for a failed attempt. */
async function completeFailedAttempt(args: {
  recovery: FailedAttemptDecision;
  emitAux: (e: Event) => Promise<void>;
  emit: (e: Event) => Promise<void>;
  emitAttempt: AttemptEmitter;
  discardScheduler: (waitForInFlight?: boolean) => Promise<void>;
  dropDiscardedPartial: () => void;
  failureKind: ProviderFailureKind;
  sawError: string;
  messageId: string;
  attempt: number;
  turnRetries: number;
  toolCalls: ToolUseBlock[];
  deps: AgentDeps;
  interruptResumes: number;
  discardToolCallIds: string[];
}): Promise<FailedAttemptCompletion> {
  const {
    recovery,
    emitAux,
    emit,
    emitAttempt,
    discardScheduler,
    dropDiscardedPartial,
    failureKind,
    sawError,
    messageId,
    attempt,
    turnRetries,
    toolCalls,
    deps,
  } = args;
  let interruptResumes = args.interruptResumes;
  if (recovery.kind === "end") {
    await emitAttempt("error", { failureKind });
    await discardScheduler(true);
    return { action: "break", interruptResumes };
  }
  if (recovery.kind !== "continue-interrupted" && recovery.kind !== "regenerate") {
    await emitAttempt("error", { failureKind });
    await discardScheduler(true);
    return { action: "break", interruptResumes };
  }
  const { delayMs } = recovery;

  if (recovery.kind === "continue-interrupted") {
    interruptResumes++;
    // Keep the partial output: it stays in `produced` and the persisted
    // assistant message carries it into the next request. Clearing
    // sawError makes the post-loop flow re-enter the turn loop with
    // INTERRUPT_RESUME, like a truncation resume.
    const proceed = await prepareInterruptResume({
      emitAux,
      emitAttempt,
      failureKind,
      sawError,
      attempt,
      turnRetries,
      delayMs,
      signal: deps.signal,
    });
    if (!proceed) return { action: "break", interruptResumes };
    return { action: "interrupted", interruptResumes };
  }

  // Regeneration path (no salvageable text, a tool_call was mid-stream, or
  // the interrupt budget is spent): abort and settle any early-started
  // tools from this attempt before discarding partial output and retrying.
  const proceed = await executeRegenerationRetry({
    discardToolCallIds: args.discardToolCallIds,
    toolCalls,
    deps,
    emit,
    emitAux,
    emitAttempt,
    discardScheduler,
    dropDiscardedPartial,
    failureKind,
    sawError,
    messageId,
    attempt,
    turnRetries,
    delayMs,
  });
  return { action: proceed ? "retry" : "break", interruptResumes };
}

interface FailedStreamAttemptOutcome {
  action: "break" | "regenerated" | "interrupted" | "retry";
  sawError: string | null;
  fatalError: string | null;
  providerMessages: ProviderMessage[] | undefined;
  interruptResumes: number;
  reasoningStripped: boolean;
  payloadAttempt: number;
  overflowAttempt: number;
  mediaAttempt: number;
  overflowCompacted: boolean;
}

/** Handle one failed stream attempt: seal it, run size recovery, or retry. */
async function handleFailedStreamAttempt(args: {
  params: StreamAttemptParams;
  attemptScheduler: ToolScheduler;
  sealLadder: SealState;
  attempt: number;
  messageId: string;
  streamed: StreamedTurn;
  toolCalls: ToolUseBlock[];
  assistantText: string[];
  sawError: string;
  sawFailureKind: ProviderFailureKind | undefined;
  retryAfterMs: number | undefined;
  emitAttempt: AttemptEmitter;
  interruptResumes: number;
  reasoningStripped: boolean;
  payloadAttempt: number;
  overflowAttempt: number;
  mediaAttempt: number;
  overflowCompacted: boolean;
  discardScheduler: (waitForInFlight?: boolean) => Promise<void>;
}): Promise<FailedStreamAttemptOutcome> {
  const {
    params,
    attemptScheduler,
    sealLadder,
    attempt,
    messageId,
    streamed,
    toolCalls,
    assistantText,
    sawError,
    sawFailureKind,
    retryAfterMs,
    emitAttempt,
    discardScheduler,
  } = args;
  const { deps, emit, emitAux, transcript, userText, userImages, turnRetries, sendHardBudget } = params;
  let interruptResumes = args.interruptResumes;
  let reasoningStripped = args.reasoningStripped;
  let payloadAttempt = args.payloadAttempt;
  let overflowAttempt = args.overflowAttempt;
  let mediaAttempt = args.mediaAttempt;
  let overflowCompacted = args.overflowCompacted;
  const failureKind = sawFailureKind ?? classifyProviderFailure(sawError);
  // retryGate (single gate for the payload / overflow / transient paths):
  // a failed attempt may only be regenerated transparently while none of
  // its tools has started. Once one has — above all an exclusive
  // write/execute that early-started during the stream — regenerating
  // would erase the evidence of its side effect and invite the model to
  // run it again. Seal instead: unstarted calls get a not-started stub,
  // started ones are awaited by the drain below and their REAL results are
  // written, then the loop continues from the sealed message.
  const gate = retryGate(attemptScheduler);
  if (gate.kind === "seal") {
    const sealOutcome = await executeSeal({
      attemptScheduler,
      sealLadder,
      failureKind,
      attempt,
      turnRetries,
      sawError,
      emitAttempt,
      emitAux,
      exclusiveStarted: gate.exclusiveStarted,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
    return {
      action: "break",
      sawError: null,
      fatalError: sealOutcome.fatalError,
      providerMessages: undefined,
      interruptResumes,
      reasoningStripped,
      payloadAttempt,
      overflowAttempt,
      mediaAttempt,
      overflowCompacted,
    };
  }
  const sizeResult = await prepareFailedAttemptRecovery({
    deps,
    emit,
    emitAux,
    emitAttempt,
    transcript,
    userText,
    userImages,
    messageId,
    streamed,
    gate,
    toolCalls,
    assistantText,
    attempt,
    turnRetries,
    failureKind,
    sawError,
    retryAfterMs,
    sendHardBudget,
    interruptResumes,
    reasoningStripped,
    payloadAttempt,
    overflowAttempt,
    mediaAttempt,
    overflowCompacted,
    discardScheduler,
  });
  reasoningStripped = sizeResult.reasoningStripped;
  payloadAttempt = sizeResult.payloadAttempt;
  overflowAttempt = sizeResult.overflowAttempt;
  mediaAttempt = sizeResult.mediaAttempt;
  overflowCompacted = sizeResult.overflowCompacted;
  if (sizeResult.regeneratedSize) {
    return {
      action: "regenerated",
      sawError: null,
      fatalError: null,
      providerMessages: sizeResult.regeneratedSize,
      interruptResumes,
      reasoningStripped,
      payloadAttempt,
      overflowAttempt,
      mediaAttempt,
      overflowCompacted,
    };
  }
  const kernelRecovery = decideFailedAttempt(sizeResult.decisionInput);
  const recovery = await adjudicateTurnErrorRecovery({
    deps,
    failureKind,
    sawError,
    attempt,
    turnRetries,
    kernelRecovery,
    decisionInput: sizeResult.decisionInput,
  });
  const completion = await completeFailedAttempt({
    recovery,
    emitAux,
    emit,
    emitAttempt,
    discardScheduler,
    dropDiscardedPartial: sizeResult.dropDiscardedPartial,
    failureKind,
    sawError,
    messageId,
    attempt,
    turnRetries,
    toolCalls,
    deps,
    interruptResumes,
    discardToolCallIds: gate.discardToolCallIds,
  });
  interruptResumes = completion.interruptResumes;
  const action = completion.action === "break" ? "break" : completion.action === "interrupted" ? "interrupted" : "retry";
  return {
    action,
    sawError: action === "break" ? sawError : null,
    fatalError: null,
    providerMessages: undefined,
    interruptResumes,
    reasoningStripped,
    payloadAttempt,
    overflowAttempt,
    mediaAttempt,
    overflowCompacted,
  };
}

function createAttemptDiscarder(
  getScheduler: () => ToolScheduler | null,
  setScheduler: (scheduler: ToolScheduler | null) => void,
): (waitForInFlight?: boolean) => Promise<void> {
  return async (waitForInFlight = false) => {
    const prev = getScheduler();
    setScheduler(null);
    if (!prev) return;
    await discardAttemptScheduler(prev, waitForInFlight);
  };
}

function attemptDepsFor(deps: AgentDeps, contextManagement: AgentDeps["contextManagement"]): AgentDeps {
  if (contextManagement === deps.contextManagement) return deps;
  const { contextManagement: _ignored, ...withoutContextManagement } = deps;
  return withoutContextManagement;
}

/** Stream one turn, regenerating or sealing failed attempts under retryGate. */
export async function runStreamAttempts(params: StreamAttemptParams): Promise<StreamAttemptResult> {
  const {
    deps,
    emit,
    emitAux,
    doomLoop,
    reviewEvidence,
    agentMode,
    turn,
    providerTools,
    liveContext,
    lockToolsThisTurn,
    wrapUpTrailingUser,
    systemNoticeIds,
    sealLadder,
    execLedger,
    totalUsage,
    transcript,
  } = params;
  let providerMessages = params.providerMessages;
  let sendMessages = params.sendMessages;
  let lastInputTokens = params.lastInputTokens;
  let interruptResumes = params.interruptResumes;
  let pendingProviderResume = params.pendingProviderResume;
  let messageId = `msg_${randomUUID()}`;
  let assistantText: string[] = [];
  let assistantReasoning: string[] = [];
  let sealedReasoning: SealedReasoning[] = [];
  let toolCalls: ToolUseBlock[] = [];
  let sawError: string | null = null;
  let sawFailureKind: ProviderFailureKind | undefined;
  let retryAfterMs: number | undefined;
  let finishReason = "stop";
  let interruptedForResume = false;
  let steeredMidStream = false;
  let overflowCompacted = false;
  let overflowAttempt = 0;
  let payloadAttempt = 0;
  let mediaAttempt = 0;
  let reasoningStripped = false;
  let sealedFatalError: string | null = null;
  let abortedAtSeal: ToolCallSnapshot[] | null = null;
  let toolScheduler: ToolScheduler | null = null;
  let provenance = boundProviderProvenance(deps, deps.provider);
  let contextManagement = deps.contextManagement;
  const discardScheduler = createAttemptDiscarder(
    () => toolScheduler,
    (next) => {
      toolScheduler = next;
    },
  );

  for (let attempt = 0; ; attempt++) {
    messageId = `msg_${randomUUID()}`;
    assistantText = [];
    assistantReasoning = [];
    sealedReasoning = [];
    toolCalls = [];
    sawError = null;
    sawFailureKind = undefined;
    finishReason = "stop";
    steeredMidStream = false;
    const attemptScheduler = createAttemptScheduler(deps, execLedger, emit, emitAux, agentMode, doomLoop, reviewEvidence, toolCalls);
    toolScheduler = attemptScheduler;
    const streamed = await streamProviderTurn(messageId, {
      deps: attemptDepsFor(deps, contextManagement),
      emit,
      emitAux,
      execLedger,
      providerMessages,
      providerTools,
      liveContext,
      lockToolsThisTurn,
      wrapUpTrailingUser,
      disableReasoning: params.disableReasoning,
      providerOnlyTrailingCount: params.providerOnlyTrailingCount,
      systemNoticeIds,
      toolScheduler,
      ...(params.inputPrepermission ? { inputPrepermission: params.inputPrepermission } : {}),
      state: {
        assistantText,
        assistantReasoning,
        sealedReasoning,
        toolCalls,
        totalUsage,
        lastInputTokens,
      },
    });
    sendMessages = streamed.sendMessages;
    lastInputTokens = streamed.lastInputTokens;
    sawError = streamed.error;
    sawFailureKind = streamed.failureKind;
    retryAfterMs = streamed.retryAfterMs;
    steeredMidStream = streamed.steeredMidStream;
    finishReason = streamed.finishReason;
    provenance = streamed.provenance;
    const emitAttempt = makeAttemptEmitter(emit, turn, attempt, streamed, finishReason);
    if (deps.signal?.aborted) {
      // User stop: same rule as retryGate. Nothing further starts; running
      // calls get the abort, pending ones a not-started stub, settled ones
      // keep their REAL result. The batch is written after the assistant
      // message (abort branch below) instead of being thrown away.
      abortedAtSeal = await executeUserAbort(attemptScheduler, emitAttempt);
      break;
    }
    if (!sawError) {
      sealLadder.resetSeals();
      break;
    }
    if (contextManagement && isUnsupportedContextManagementError(sawError)) {
      const rejectedMessage = sawError;
      contextManagement = undefined;
      deps.onNativeCompactionTriggerRejected?.(rejectedMessage);
      const gate = retryGate(attemptScheduler);
      if (gate.kind === "regenerate") {
        const proceeded = await executeRegenerationRetry({
          discardToolCallIds: gate.discardToolCallIds,
          toolCalls,
          deps,
          emit: params.emit,
          emitAux: params.emitAux,
          emitAttempt,
          discardScheduler,
          dropDiscardedPartial: () => transcript.dropProduced((e) => isDiscardedPartialEvent(e, messageId, streamed.callIds)),
          failureKind: "fatal",
          sawError: `context_management unsupported; retrying without server-side compaction (${rejectedMessage.slice(0, 200)})`,
          messageId,
          attempt,
          turnRetries: params.turnRetries,
          delayMs: 0,
        });
        if (proceeded) {
          sawError = null;
          sawFailureKind = undefined;
          continue;
        }
        break;
      }
    }
    const failed = await handleFailedStreamAttempt({
      params,
      attemptScheduler,
      sealLadder,
      attempt,
      messageId,
      streamed,
      toolCalls,
      assistantText,
      sawError,
      sawFailureKind,
      retryAfterMs,
      emitAttempt,
      interruptResumes,
      reasoningStripped,
      payloadAttempt,
      overflowAttempt,
      mediaAttempt,
      overflowCompacted,
      discardScheduler,
    });
    sawError = failed.sawError;
    interruptResumes = failed.interruptResumes;
    reasoningStripped = failed.reasoningStripped;
    payloadAttempt = failed.payloadAttempt;
    overflowAttempt = failed.overflowAttempt;
    mediaAttempt = failed.mediaAttempt;
    overflowCompacted = failed.overflowCompacted;
    if (failed.fatalError !== null) sealedFatalError = failed.fatalError;
    if (failed.action === "break") break;
    if (failed.action === "regenerated") {
      providerMessages = failed.providerMessages ?? providerMessages;
      continue;
    }
    if (failed.action === "interrupted") {
      pendingProviderResume = INTERRUPT_RESUME;
      interruptedForResume = true;
      break;
    }
  }

  return {
    sendMessages,
    lastInputTokens,
    interruptResumes,
    pendingProviderResume,
    messageId,
    assistantText,
    assistantReasoning,
    sealedReasoning,
    toolCalls,
    sawError,
    finishReason,
    interruptedForResume,
    steeredMidStream,
    sealedFatalError,
    abortedAtSeal,
    toolScheduler,
    provenance,
  };
}
