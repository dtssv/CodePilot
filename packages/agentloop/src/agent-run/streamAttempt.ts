// Provider stream attempts: streaming, retry regeneration, and retryGate sealing.

import { randomUUID } from "node:crypto";
import type {
  ProviderFailureKind,
  ProviderMessage,
  ProviderToolDef,
} from "@codepilot/contracts/chatProvider.js";
import type { ImageAttachment, ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { ReviewEvidence } from "@codepilot/permissions/permissionClassifier.js";
import type { ExecLedger } from "./execLedger.js";
import { classifyProviderFailure, isInvalidThinkingSignatureError } from "@codepilot/providers/transientError.js";

export { isInvalidThinkingSignatureError } from "@codepilot/providers/failure.js";
import {
  ToolScheduler,
  retryGate,
  type ToolCallSnapshot,
} from "../toolScheduler.js";
import {
  INTERRUPT_RESUME,
  MAX_INTERRUPT_RESUMES,
} from "../agent-resume.js";
import type { DoomLoopDetector } from "@codepilot/agentkernel/doomLoop.js";
import type { AgentDeps, AgentRunInput } from "@codepilot/agentkernel/types.js";
import { decideAttemptFailureRecovery, TURN_ERROR_HOOK_EXTRA_RETRIES } from "./attemptRecovery.js";
import { backoffDelayMs } from "./backoff.js";
import { streamProviderTurn, type SealedReasoning } from "./streamTurn.js";
import { executeSizeRecovery, type SizeRecoveryState } from "./sizeRecovery.js";
import type { SealLadder } from "./sealLadder.js";
import type { InputPrepermission } from "./inputPrepermission.js";
import {
  discardAttemptScheduler,
  isDiscardedPartialEvent,
} from "./attemptSealing.js";
import { createAttemptRegenerationPreparer } from "./attemptRegeneration.js";
import { makeAttemptEmitter } from "./attemptEvents.js";
import { executeSeal, executeUserAbort } from "./attemptSealing.js";
import { executeRegenerationRetry, prepareInterruptResume, tryRegenerationRetry } from "./attemptRecovery.js";
import { createAttemptScheduler } from "./attemptScheduler.js";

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
  userImages?: ImageAttachment[];
  contextBudget?: number;
  sendHardBudget: number;
  maxUnfoldedToolResults?: number;
  foldStubMemo?: Map<string, string>;
  providerTools: ProviderToolDef[];
  liveContext: string;
  lockToolsThisTurn: boolean;
  wrapUpTrailingUser?: string;
  disableReasoning?: boolean;
  /** Durable system notices included in liveContext; carried into each request
   * timing row so only a successful provider request acknowledges delivery. */
  systemNoticeIds?: readonly string[];
  sealLadder: SealLadder;
  inputPrepermission?: InputPrepermission;
  execLedger?: import("./execLedger.js").ExecLedger;
  interruptResumes: number;
  pendingProviderResume: string | null;
  providerOnlyTrailingCount: number;
  lastInputTokens: number;
  totalUsage: { input: number; output: number; cacheRead: number; cacheWrite: number };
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
}

/** Stream one turn, regenerating or sealing failed attempts under retryGate. */
export async function runStreamAttempts(
  params: StreamAttemptParams,
): Promise<StreamAttemptResult> {
  const {
    deps,
    emit,
    emitAux,
    doomLoop,
    reviewEvidence,
    agentMode,
    turnRetries,
    turn,
    userImages,
    contextBudget,
    sendHardBudget,
    maxUnfoldedToolResults,
    foldStubMemo,
    providerTools,
    liveContext,
    lockToolsThisTurn,
    wrapUpTrailingUser,
    systemNoticeIds,
    sealLadder,
    execLedger,
    totalUsage,
  } = params;
  const transcript = params.transcript;
  const userText = params.userText;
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
  let tokenBudgetReset = false;
  let overflowAttempt = 0;
  let payloadAttempt = 0;
  let reasoningStripped = false;
  let sealedFatalError: string | null = null;
  let abortedAtSeal: ToolCallSnapshot[] | null = null;
  let toolScheduler: ToolScheduler | null = null;

    const discardScheduler = async (waitForInFlight = false): Promise<void> => {
      const prev = toolScheduler;
      toolScheduler = null;
      if (!prev) return;
      await discardAttemptScheduler(prev, waitForInFlight);
    };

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
      const attemptScheduler = createAttemptScheduler(
        deps, execLedger, emit, emitAux, agentMode, doomLoop, reviewEvidence, toolCalls,
      );
      toolScheduler = attemptScheduler;
      const streamed = await streamProviderTurn(messageId, {
        deps,
        emit,
        emitAux,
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
        });
        if (sealOutcome.fatalError !== null) sealedFatalError = sealOutcome.fatalError;
        sawError = null;
        break;
      }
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
        ...(contextBudget !== undefined ? { contextBudget } : {}),
        ...(maxUnfoldedToolResults !== undefined ? { maxUnfoldedToolResults } : {}),
        ...(foldStubMemo ? { foldStubMemo } : {}),
      });

      // Size/validity recovery ladder: reasoning-strip, payload byte-size
      // shrink, then overflow shrink/compaction — decision and execution
      // live in sizeRecovery.ts; loop-carried counters ride the state bag.
      const sizeState: SizeRecoveryState = { reasoningStripped, payloadAttempt, overflowAttempt, overflowCompacted, tokenBudgetReset };
      const regeneratedSize = await executeSizeRecovery({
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
        resetTokenBudget: deps.resetTokenBudget,
        transcript,
      });
      reasoningStripped = sizeState.reasoningStripped;
      payloadAttempt = sizeState.payloadAttempt;
      overflowAttempt = sizeState.overflowAttempt;
      overflowCompacted = sizeState.overflowCompacted;
      tokenBudgetReset = sizeState.tokenBudgetReset;
      if (regeneratedSize) {
        providerMessages = regeneratedSize;
        continue;
      }
 // A transient failure (dropped connection, overloaded gateway).
      const kernelRecovery = decideAttemptFailureRecovery({
        failureKind,
        attempt,
        turnRetries,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        streamedToolCallCount: streamed.callIds.size,
        partialText: assistantText.join(""),
        interruptResumes,
      });
      let recovery = kernelRecovery;
      // TurnError adjudication: hooks may tighten retry to end or loosen end
      // to retry. Two kernel invariants no chain output crosses: a
      // content_policy end is final (retrying re-sends the flagged content)
      // and hook-extended retries stop at the hard ceiling.
      if (deps.hooks) {
        const adjudicated = await deps.hooks
          .runTurnError({
            event: "TurnError",
            failureKind,
            error: (sawError ?? "").slice(0, 500),
            attempt,
            turnRetries,
            kernelDecision: kernelRecovery.kind === "end" ? "end" : "retry",
            kernelDelayMs: kernelRecovery.kind === "end" ? 0 : kernelRecovery.delayMs,
            cwd: deps.cwd,
          })
          .catch(() => undefined);
        if (adjudicated) {
          if (adjudicated.decision === "end" && kernelRecovery.kind !== "end") {
            recovery = { kind: "end" };
          } else if (adjudicated.decision === "retry") {
            if (kernelRecovery.kind === "end") {
              if (failureKind === "content_policy") {
                deps.hooks.onWarning?.(
                  "TurnError chain retried a content_policy failure — refused: retrying re-sends the flagged content",
                );
              } else if (attempt >= turnRetries + TURN_ERROR_HOOK_EXTRA_RETRIES) {
                deps.hooks.onWarning?.(
                  `TurnError chain retry refused at the hard retry ceiling (attempt ${attempt})`,
                );
              } else {
                // Upgraded retries re-derive the flavor from the same inputs
                // the kernel policy uses, and floor the delay at the kernel
                // backoff and the provider's own rate-limit hint — the chain
                // clamped only against the baseline it was shown.
                const delayMs = Math.max(
                  adjudicated.delayMs,
                  backoffDelayMs(attempt),
                  retryAfterMs ?? 0,
                );
                recovery =
                  streamed.callIds.size === 0 &&
                  assistantText.join("").trim() !== "" &&
                  interruptResumes < MAX_INTERRUPT_RESUMES
                    ? { kind: "continue-interrupted", delayMs }
                    : { kind: "regenerate", delayMs };
              }
            } else {
              recovery = { ...kernelRecovery, delayMs: adjudicated.delayMs };
            }
          }
        }
      }
      if (recovery.kind === "end") {
        await emitAttempt("error", { failureKind });
        await discardScheduler(true);
        break;
      }
      const { delayMs } = recovery;

      if (recovery.kind === "continue-interrupted") {
        interruptResumes++;
        // Keep the partial output: it stays in `produced` and the persisted
        // assistant message carries it into the next request. Clearing
        // sawError makes the post-loop flow re-enter the turn loop with
        // INTERRUPT_RESUME, like a truncation resume.
        const proceed = await prepareInterruptResume({
          emitAux, emitAttempt, failureKind, sawError, attempt, turnRetries, delayMs,
          signal: deps.signal,
        });
        if (!proceed) break;
        sawError = null;
        pendingProviderResume = INTERRUPT_RESUME;
        interruptedForResume = true;
        break;
      }

      // Regeneration path (no salvageable text, a tool_call was mid-stream, or
      // the interrupt budget is spent): abort and settle any early-started
      // tools from this attempt before discarding partial output and retrying.
      const proceed = await executeRegenerationRetry({
        discardToolCallIds: gate.discardToolCallIds,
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
      if (!proceed) break;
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
  };
}
