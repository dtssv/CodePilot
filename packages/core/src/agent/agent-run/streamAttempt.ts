// Provider stream attempts: streaming, retry regeneration, and retryGate sealing.

import { randomUUID } from "node:crypto";
import type {
  ProviderFailureKind,
  ProviderMessage,
  ProviderToolDef,
} from "../../providers/types.js";
import type {
  AgentMode,
  Event,
  ImageAttachment,
  ToolUseBlock,
} from "../../types.js";
import type { ReviewEvidence } from "../../permissions/permissionClassifier.js";
import { buildProviderMessages } from "../agent-messages.js";
import { runOneTool } from "../agent-tools.js";
import { withExecLedger, type ExecLedger } from "./execLedger.js";
import { classifyProviderFailure } from "../../providers/transientError.js";

/** Anthropic signature validation names the failure two ways: the block
 * mismatch itself and the conversation-binding explanation. */
const INVALID_THINKING_SIGNATURE =
  /invalid signature in (?:a )?thinking block|thinking block[^.]*bound to a different conversation/i;

/** True when a provider error is the deterministic thinking-signature
 * rejection — recoverable by stripping stale reasoning from the send view. */
export function isInvalidThinkingSignatureError(message: string): boolean {
  return INVALID_THINKING_SIGNATURE.test(message);
}
import {
  ToolScheduler,
  parallelSafeFromTools,
  retryGate,
  type ToolCallSnapshot,
} from "../toolScheduler.js";
import {
  INTERRUPT_RESUME,
  STREAM_INTERRUPTED_CALL,
  USER_INTERRUPTED_CALL,
  hasUnparsedInput,
  WRITE_SIBLING_FAILED_CALL,
  sleepUnlessAborted,
} from "../agent-resume.js";
import type { DoomLoopDetector } from "../doomLoop.js";
import type { AgentDeps, AgentRunInput } from "../agent-types.js";
import { decideAttemptFailureRecovery } from "./attemptRecovery.js";
import { streamProviderTurn, type SealedReasoning } from "./streamTurn.js";
import { decideAttemptSizeRecovery } from "./sizeRecovery.js";
import type { SealLadder } from "./sealLadder.js";
import {
  discardAttemptScheduler,
  isDiscardedPartialEvent,
  emitSupersededInvocationAudit,
} from "./attemptSealing.js";
import { buildAttemptEvent, usageForAttempt } from "./attemptEvents.js";

export type { SealedReasoning } from "./streamTurn.js";

export interface StreamAttemptParams {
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
  /** Durable system notices included in liveContext; carried into each request
   * timing row so only a successful provider request acknowledges delivery. */
  systemNoticeIds?: readonly string[];
  sealLadder: SealLadder;
  execLedger?: import("./execLedger.js").ExecLedger;
  interruptResumes: number;
  pendingProviderResume: string | null;
  lastInputTokens: number;
  totalUsage: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface StreamAttemptResult {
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
      const baseParallelSafe = parallelSafeFromTools((name) => deps.tools.get(name));
      const settledIds = new Set<string>();
      const attemptScheduler: ToolScheduler = new ToolScheduler({
        isParallelSafe: baseParallelSafe,
        // Incomplete JSON args must wait for the sealed finish reason so
        // awaitAll can emit TRUNCATED_CALL vs MALFORMED_CALL — never execute.
        mayEarlyStart: (tc) => !hasUnparsedInput(tc),
        isNonExecutable: (tc) => hasUnparsedInput(tc),
        maxConcurrency: deps.config.maxToolConcurrency,
        run: (tc) => withExecLedger(execLedger, (c) => runOneTool(c, deps, emit, agentMode, doomLoop, attemptScheduler.signal, reviewEvidence))(tc),
        onSettled: (tc) => {
          settledIds.add(tc.id);
          // Notify UI of remaining in-flight tools while keeping batch-level
          // redaction and result budget intact until awaitAll completes.
          const remaining = toolCalls
            .filter((c) => !settledIds.has(c.id))
            .map((c) => c.name);
          if (remaining.length > 0) {
            void emitAux({
              type: "activity",
              phase: "tools",
              since: Date.now(),
              tools: remaining,
            });
          }
        },
      });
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
        systemNoticeIds,
        toolScheduler,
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
      const emitAttempt = async (
        outcome: Extract<Event, { type: "attempt" }>["outcome"],
        extra: Partial<Pick<
          Extract<Event, { type: "attempt" }>,
          "failureKind" | "sealedToolCalls" | "shrinkStep"
        >> = {},
      ): Promise<void> => {
        const usage = usageForAttempt(streamed.usage);
        await emit(buildAttemptEvent({
          turn,
          attemptIndex: attempt,
          outcome,
          ...(streamed.finishReasonObserved ? { finishReason } : {}),
          ...(usage ? { usage } : {}),
          ...extra,
        })).catch(() => undefined);
      };
      if (deps.signal?.aborted) {
        // User stop: same rule as retryGate. Nothing further starts; running
        // calls get the abort, pending ones a not-started stub, settled ones
        // keep their REAL result. The batch is written after the assistant
        // message (abort branch below) instead of being thrown away.
        abortedAtSeal = attemptScheduler.snapshot();
        attemptScheduler.discard(USER_INTERRUPTED_CALL, {
          code: "cancelled",
          retryable: true,
          origin: "user",
        });
        await emitAttempt("aborted");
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
        attemptScheduler.stubMatching(() => true, {
          content: STREAM_INTERRUPTED_CALL,
          isError: true,
          error: { code: "interrupted", retryable: true, origin: "runtime" },
        });
        // A size rejection can't just be re-sent after a seal: the sealed
        // results only make the next request bigger. The ladder carries the
        // next body/budget shrink step into the follow-up request.
        const seal = sealLadder.recordSeal(
          failureKind,
          attempt,
          turnRetries,
        );
        const { retryable, delayMs } = seal;
        const sealedToolCalls = attemptScheduler.snapshot().filter((slot) => slot.ran).length;
        if (!retryable) sealedFatalError = sawError;
        await emitAttempt(retryable ? "sealed" : "error", {
          failureKind,
          sealedToolCalls,
          ...(seal.shrinkStep ? { shrinkStep: seal.shrinkStep } : {}),
        });
        await emitAux({
          type: "retry",
          attempt: attempt + 1,
          maxAttempts: turnRetries,
          delayMs,
          reason:
            `${sawError} — ${gate.exclusiveStarted ? "a write/execute tool" : "a tool"} had already ` +
            `started, so its result is kept${retryable ? " and the turn continues" : ""}`,
        });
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
      const emitSupersededAudit = async (): Promise<void> => {
        await emitSupersededInvocationAudit({
          toolCallIds: gate.discardToolCallIds,
          toolCalls,
          deps,
          emit,
        });
      };

      // Payload-too-large (byte/size rejection): shrink the REQUEST BODY, not
      // the transcript's token count. Fold every tool result, drop inline
      // images, and tighten the send budget hard — compaction would not help a
      // size rejection. Kept on its own bounded ladder so it cannot loop.
      // Signature-invalid thinking is a deterministic wire-validity failure,
      // not a size problem: reasoning signatures bind to the exact request
      // prefix they were minted under, so once the tool list, system prompt,
      // or earlier history shifts mid-session the replay is a guaranteed 400
      // on every retry. The server naming it is the definitive signal — strip
      // reasoning from the send view once and retry. The transcript keeps the
      // blocks; only the wire loses them.
      if (!reasoningStripped && INVALID_THINKING_SIGNATURE.test(sawError)) {
        reasoningStripped = true;
        try {
          await emitSupersededAudit();
          await discardScheduler(true);
          dropDiscardedPartial();
          providerMessages = buildProviderMessages(
            transcript.history,
            transcript.produced,
            userText,
            userImages,
            {
              contextBudget,
              hardBudget: sendHardBudget,
              maxUnfoldedToolResults,
              dropReasoning: true,
              ...(foldStubMemo ? { stubMemo: foldStubMemo } : {}),
            },
          );
          await emitAux({
            type: "retry",
            attempt: attempt + 1,
            maxAttempts: turnRetries,
            delayMs: 0,
            reason: "thinking-block signature rejected — retrying without replaying stale reasoning",
          });
          await emitAttempt("retry", { failureKind });
          continue;
        } catch {
          /* strip rebuild failed — fall through to normal error handling */
        }
      }

      const sizeRecovery = decideAttemptSizeRecovery({
        failureKind,
        payloadAttempt,
        overflowAttempt,
        emergencyCompactionEnabled: deps.config.emergencyCompactOnOverflow !== false,
        compactNowAvailable: deps.compactNow !== undefined,
        overflowCompacted,
      });
      if (sizeRecovery.kind === "payload-shrink") {
        const step = sizeRecovery.step;
        payloadAttempt += 1;
        try {
          await emitSupersededAudit();
          await discardScheduler(true);
          dropDiscardedPartial();
          providerMessages = buildProviderMessages(
            transcript.history,
            transcript.produced,
            userText,
            userImages,
            {
              contextBudget,
              hardBudget: Math.max(3_000, Math.floor(sendHardBudget * step)),
              // Fold ALL tool results (keep none unfolded) so the largest
              // bodies are replaced by artifact pointers, and drop inline images
              // from the send view — both are the usual cause of a size
              // rejection and neither is fixed by token compaction.
              maxUnfoldedToolResults: 0,
              dropImages: true,
              ...(foldStubMemo ? { stubMemo: foldStubMemo } : {}),
            },
          );
          await emitAux({
            type: "retry",
            attempt: attempt + 1,
            maxAttempts: turnRetries,
            delayMs: 0,
            reason: `request too large — shrinking the request body to ${Math.round(step * 100)}% and retrying`,
          });
          await emitAttempt("retry", { failureKind, shrinkStep: "payload" });
          continue;
        } catch {
          /* body shrink failed — fall through to normal error handling */
        }
      }

 // Context-overflow is recoverable by shrinking, not by regenerating.
 // On the first overflow force a compaction; on each subsequent overflow
 // shrink the send budget by the next proportional step.
 // `shrinkStepsFor("overflow")` bounds how far we go so a model that overflows
 // no matter what can't loop forever.
      if (sizeRecovery.kind === "overflow-shrink") {
        const step = sizeRecovery.step;
        overflowAttempt += 1;
        try {
          // First overflow: compact the history once. Later overflows just
          // shrink the budget (the history is already summarised).
          if (sizeRecovery.compact && deps.compactNow) {
            overflowCompacted = true;
            const next = await deps.compactNow();
            if (next) transcript.replaceHistory(next);
          }
          // Abort any early-started tools, drop discarded partial output, then rebuild smaller.
          await emitSupersededAudit();
          await discardScheduler(true);
          dropDiscardedPartial();
          providerMessages = buildProviderMessages(transcript.history, transcript.produced, userText, userImages, {
            contextBudget,
            hardBudget: Math.max(3_000, Math.floor(sendHardBudget * step)),
            maxUnfoldedToolResults,
            ...(foldStubMemo ? { stubMemo: foldStubMemo } : {}),
          });
          await emitAux({
            type: "retry",
            attempt: attempt + 1,
            maxAttempts: turnRetries,
            delayMs: 0,
            reason: `context overflow — shrinking to ${Math.round(step * 100)}% and retrying`,
          });
          await emitAttempt("retry", { failureKind, shrinkStep: "overflow" });
          continue;
        } catch {
          /* compaction failed — fall through to normal error handling */
        }
      }
 // A transient failure (dropped connection, overloaded gateway).
      const recovery = decideAttemptFailureRecovery({
        failureKind,
        attempt,
        turnRetries,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        streamedToolCallCount: streamed.callIds.size,
        partialText: assistantText.join(""),
        interruptResumes,
      });
      if (recovery.kind === "end") {
        await emitAttempt("error", { failureKind });
        await discardScheduler(true);
        break;
      }
      const { delayMs } = recovery;

      if (recovery.kind === "continue-interrupted") {
        interruptResumes++;
        await emitAux({
          type: "retry",
          attempt: attempt + 1,
          maxAttempts: turnRetries,
          delayMs,
          reason: `${sawError} — continuing from the interrupted point`,
        });
        if (!(await sleepUnlessAborted(delayMs, deps.signal))) break;
        await emitAttempt("retry", { failureKind });
        // Keep the partial output: it stays in `produced` and the persisted
        // assistant message carries it into the next request. Clearing
        // sawError makes the post-loop flow re-enter the turn loop with
        // INTERRUPT_RESUME, like a truncation resume.
        sawError = null;
        pendingProviderResume = INTERRUPT_RESUME;
        interruptedForResume = true;
        break;
      }

      // Regeneration path (no salvageable text, a tool_call was mid-stream, or
      // the interrupt budget is spent): abort and settle any early-started
      // tools from this attempt before discarding partial output and retrying.
      await emitSupersededAudit();
      await discardScheduler(true);
      await emitAux({
        type: "retry",
        attempt: attempt + 1,
        maxAttempts: turnRetries,
        delayMs,
        reason: sawError,
        discardMessageId: messageId,
        // retryGate guarantees none of these started (see RetryGateDecision).
        ...(gate.discardToolCallIds.length > 0
          ? { discardToolCallIds: gate.discardToolCallIds }
          : {}),
      });
      // Drop the discarded attempt's streamed events so the transcript
      // only keeps the turn that succeeded.
      dropDiscardedPartial();
      if (!(await sleepUnlessAborted(delayMs, deps.signal))) break;
      await emitAttempt("retry", { failureKind });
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
