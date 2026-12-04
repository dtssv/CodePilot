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
import { classifyProviderFailure } from "../transientError.js";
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
  sleepUnlessAborted,
} from "../agent-resume.js";
import { unexecutedInvocationFinished } from "../../tools/toolInvocation.js";
import type { DoomLoopDetector } from "../doomLoop.js";
import type { AgentDeps, AgentRunInput } from "../agent-types.js";
import { decideAttemptFailureRecovery } from "./attemptRecovery.js";
import { streamProviderTurn, type SealedReasoning } from "./streamTurn.js";
import { decideAttemptSizeRecovery } from "./sizeRecovery.js";
import type { SealLadder } from "./sealLadder.js";

export type { SealedReasoning } from "./streamTurn.js";

export interface StreamAttemptParams {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  doomLoop: DoomLoopDetector;
  reviewEvidence: () => ReviewEvidence;
  agentMode: AgentMode;
  turnRetries: number;
  input: AgentRunInput;
  setInput: (next: AgentRunInput) => void;
  produced: Event[];
  providerMessages: ProviderMessage[];
  sendMessages: ProviderMessage[];
  userImages?: ImageAttachment[];
  contextBudget?: number;
  sendHardBudget: number;
  maxUnfoldedToolResults?: number;
  stableSizeFold: boolean;
  foldStubMemo?: Map<string, string>;
  providerTools: ProviderToolDef[];
  liveContext: string;
  lockToolsThisTurn: boolean;
  wrapUpTrailingUser?: string;
  /** Durable system notices included in liveContext; carried into each request
   * timing row so only a successful provider request acknowledges delivery. */
  systemNoticeIds?: readonly string[];
  sealLadder: SealLadder;
  interruptResumes: number;
  pendingProviderResume: string | null;
  lastInputTokens: number;
  totalUsage: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface StreamAttemptResult {
  input: AgentRunInput;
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
    produced,
    userImages,
    contextBudget,
    sendHardBudget,
    maxUnfoldedToolResults,
    stableSizeFold,
    foldStubMemo,
    providerTools,
    liveContext,
    lockToolsThisTurn,
    wrapUpTrailingUser,
    systemNoticeIds,
    sealLadder,
    totalUsage,
  } = params;
  let input = params.input;
  const replaceInput = (next: AgentRunInput): void => {
    input = next;
    params.setInput(next);
  };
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
  let sealedFatalError: string | null = null;
  let abortedAtSeal: ToolCallSnapshot[] | null = null;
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
        run: (tc) => runOneTool(tc, deps, emit, agentMode, doomLoop, attemptScheduler.signal, reviewEvidence),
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
        const { retryable, delayMs } = sealLadder.recordSeal(
          failureKind,
          attempt,
          turnRetries,
        );
        if (!retryable) sealedFatalError = sawError;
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
        for (let i = produced.length - 1; i >= 0; i--) {
          const e = produced[i]!;
          if ((e.type === "message_delta" && e.messageId === messageId) ||
              (e.type === "tool_call" && streamed.callIds.has(e.id))) {
            produced.splice(i, 1);
          }
        }
      };

      // A regenerated attempt is deliberately absent from the model-visible
      // transcript, but the already-persisted streamed tool_call rows still
      // need a durable terminal fact. Canonical lifecycle rows carry that fact
      // without reintroducing the discarded call into the model context.
      const emitSupersededAudit = async (): Promise<void> => {
        for (const id of gate.discardToolCallIds) {
          const tc = toolCalls.find((call) => call.id === id);
          if (!tc) continue;
          await emit(unexecutedInvocationFinished(
            tc,
            deps.tools.get(tc.name),
            { code: "superseded", retryable: true, origin: "runtime" },
          )).catch(() => undefined);
        }
      };

      // Payload-too-large (byte/size rejection): shrink the REQUEST BODY, not
      // the transcript's token count. Fold every tool result, drop inline
      // images, and tighten the send budget hard — compaction would not help a
      // size rejection. Kept on its own bounded ladder so it cannot loop.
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
            input.history,
            produced,
            input.userText,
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
              stableSizeFold: false,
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
            if (next) replaceInput({ ...input, history: next });
          }
          // Abort any early-started tools, drop discarded partial output, then rebuild smaller.
          await emitSupersededAudit();
          await discardScheduler(true);
          dropDiscardedPartial();
          providerMessages = buildProviderMessages(input.history, produced, input.userText, userImages, {
            contextBudget,
            hardBudget: Math.max(3_000, Math.floor(sendHardBudget * step)),
            maxUnfoldedToolResults,
            stableSizeFold,
            ...(foldStubMemo ? { stubMemo: foldStubMemo } : {}),
          });
          await emitAux({
            type: "retry",
            attempt: attempt + 1,
            maxAttempts: turnRetries,
            delayMs: 0,
            reason: `context overflow — shrinking to ${Math.round(step * 100)}% and retrying`,
          });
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
    }


  return {
    input,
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
