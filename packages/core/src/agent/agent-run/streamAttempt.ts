// Provider stream attempts: streaming, retry regeneration, and retryGate sealing.

import { randomUUID } from "node:crypto";
import type {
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
import { applyContextTransform } from "../../compaction/contextTransform.js";
import { detectOutputIssue } from "../../compaction/textDegeneration.js";
import { getTracer } from "../../telemetry/telemetry.js";
import {
  buildProviderMessages,
  streamOnce,
} from "../agent-messages.js";
import { runOneTool } from "../agent-tools.js";
import { classifyProviderFailure } from "../transientError.js";
import { DEFAULT_FETCH_MAX_RETRIES } from "../../providers/retry.js";
import {
  JOB_DISPLAY_TOOLS,
  attachJobCommandForDisplay,
} from "../../tools/bashJobs.js";
import { isAbortError } from "../agent-barrier.js";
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
import type { DoomLoopDetector } from "../doomLoop.js";
import type { AgentDeps, AgentRunInput } from "../agent-types.js";
import { decideAttemptFailureRecovery } from "./attemptRecovery.js";
import { decideAttemptSizeRecovery } from "./sizeRecovery.js";
import type { SealLadder } from "./sealLadder.js";

export type SealedReasoning = { text: string; signature?: string; id?: string };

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
      const streamed = await streamTurn(messageId);
      sawError = streamed.error;
      retryAfterMs = streamed.retryAfterMs;
      steeredMidStream = streamed.steeredMidStream;
      if (deps.signal?.aborted) {
        // User stop: same rule as retryGate. Nothing further starts; running
        // calls get the abort, pending ones a not-started stub, settled ones
        // keep their REAL result. The batch is written after the assistant
        // message (abort branch below) instead of being thrown away.
        abortedAtSeal = attemptScheduler.snapshot();
        attemptScheduler.discard(USER_INTERRUPTED_CALL);
        break;
      }
      if (!sawError) {
        sealLadder.resetSeals();
        break;
      }
      const failureKind = classifyProviderFailure(sawError);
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

      // Payload-too-large (byte/size rejection): shrink the REQUEST BODY, not
      // the transcript's token count. Fold every tool result, drop inline
      // images, and tighten the send budget hard — compaction would not help a
      // size rejection. Kept on its own bounded ladder so it cannot loop.
      const sizeRecovery = decideAttemptSizeRecovery({
        failureKind,
        payloadAttempt,
        overflowAttempt,
        autoCompactEnabled: deps.config.autoCompact !== false,
        compactNowAvailable: deps.compactNow !== undefined,
        overflowCompacted,
      });
      if (sizeRecovery.kind === "payload-shrink") {
        const step = sizeRecovery.step;
        payloadAttempt += 1;
        try {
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

    async function streamTurn(id: string): Promise<{
      error: string | null;
      retryAfterMs?: number;
      callIds: Set<string>;
      steeredMidStream: boolean;
    }> {
      const callIds = new Set<string>();
      let error: string | null = null;
      let retryAfterMs: number | undefined;
      let steeredMidStream = false;
      // Snapshot the steer signal for THIS request. The host may rotate the
      // underlying controller after a steer is consumed, so each request reads
      // the current one.
      const steerSignal = deps.getSteerSignal?.();
 // Live degeneration guard: abort the stream when accumulating text goes
 // periodic (a weak model looping one clause), re-checked every few KB to stay
 // cheap. Thresholds configurable via `degeneration.*`; can be disabled.
      const degenCfg = deps.config.degeneration;
      const degenEnabled = degenCfg?.enabled !== false;
      let repetitionCheckedAt = 0;
      const REPETITION_CHECK_EVERY = degenCfg?.checkEveryChars ?? 2_000;
      // Bias toward not interrupting: require near-total periodicity before
      // stopping, since true degeneration is almost perfectly periodic while
      // legitimate repetitive output (tables, code) is only approximately so.
      // This floor applies only without an explicit `degeneration.threshold`.
      const LIVE_DEGEN_THRESHOLD = 0.98;
 // Per-request timing (persisted as a `request` event for diagnostics).
      const startedAt = Date.now();
      let ttftMs: number | undefined;
      const markFirstToken = (): void => {
        if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
      };
 // Telemetry: one child span per provider stream (no-op when disabled).
      const tracer = getTracer();
      const llmSpan = tracer.enabled
        ? tracer.startSpan("codepilot.llm_call", {
            parentSpanId: deps.parentSpan?.spanId,
            attributes: {
              "codepilot.model": deps.config.model ?? deps.provider.defaultModel,
              "codepilot.message_count": providerMessages.length,
              "codepilot.tool_count": providerTools.length,
            },
            kind: 3, // client
          })
        : undefined;
      const llmUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheBreakpoints: 0 };
      const onRetry = (info: { attempt: number; maxAttempts?: number; delayMs: number; reason: string }): void => {
        void emitAux({
          type: "retry",
          attempt: info.attempt,
          maxAttempts: info.maxAttempts ?? deps.provider.maxRetries ?? DEFAULT_FETCH_MAX_RETRIES,
          delayMs: info.delayMs,
          reason: info.reason,
        });
      };

      await emitAux({ type: "activity", phase: "model", since: startedAt });
      // Plugin context transform (source-safe): a plugin may prune / window /
      // inject-memory into what the model sees for THIS request only. Runs on a
      // copy, after the consistency check (which validates CodePilot's own
      // view), validated + fail-soft so a bad transform never sends a malformed
      // request. The persisted transcript is untouched.
      sendMessages = applyContextTransform(
        providerMessages,
        deps.contextTransform,
        (reason) =>
          void emitAux({
            type: "error",
            message: `context transform ignored — ${reason}`,
            recoverable: true,
          }),
      );
      let degenerated = false;
      try {
        for await (const ev of streamOnce(deps.provider, deps, sendMessages, providerTools, id, {
          liveContext,
          onRetry,
          onRateLimit: deps.onRateLimit,
          toolChoice: lockToolsThisTurn ? "none" : undefined,
          steerSignal,
          trailingUser: wrapUpTrailingUser,
        })) {
          if (deps.signal?.aborted) break;
          if (steerSignal?.aborted) { steeredMidStream = true; break; }
          switch (ev.kind) {
            case "text_delta": {
              markFirstToken();
              assistantText.push(ev.text);
              await emit({
                type: "message_delta",
                messageId: id,
                delta: { type: "text", text: ev.text },
              });
              // Abort a runaway phrase-repetition loop before it exhausts the
              // output budget. Checked only every few KB of new text, and only
              // when the guard is enabled.
              const soFarLen = assistantText.reduce((n, s) => n + s.length, 0);
              if (degenEnabled && soFarLen - repetitionCheckedAt >= REPETITION_CHECK_EVERY) {
                repetitionCheckedAt = soFarLen;
                const rep = detectOutputIssue(assistantText.join(""), "phrase", {
                  windowChars: degenCfg?.windowChars,
                  maxPeriod: degenCfg?.maxPeriod,
                  minRepeats: degenCfg?.minRepeats,
                  threshold: degenCfg?.threshold ?? LIVE_DEGEN_THRESHOLD,
                });
                if (rep && rep.mode === "phrase") {
                  // Say "stopped", not "aborted": this is a deliberate
                  // non-transient stop, and the transient-error classifier keys
                  // off words like "aborted" to decide whether to retry.
                  error =
                    `output degenerated into a repeating loop ` +
                    `(${JSON.stringify(rep.unit.slice(0, 40))}×${rep.repeats}) — stopped`;
                  degenerated = true;
                  // Telemetry for tuning thresholds / spotting false positives.
                  await emitAux({
                    type: "degeneration",
                    action: "stopped",
                    unit: rep.unit.slice(0, 40),
                    repeats: rep.repeats,
                    soFarLen,
                  });
                }
              }
              break;
            }
            case "thinking_delta":
              markFirstToken();
              // Reasoning streams live for the UI and is also accumulated so
              // the final assistant `message` can persist a `reasoning` block
              // (transcript / export). It is NOT folded into assistantText —
              // the visible answer / tool calls are what the loop acts on.
              assistantReasoning.push(ev.text);
              await emit({
                type: "message_delta",
                messageId: id,
                delta: { type: "reasoning", text: ev.text },
              });
              break;
            case "thinking_block":
              // The provider sealed the thinking block streamed so far. Keep
              // it as its own reasoning block (with signature) instead of
              // merging it into the unsigned tail.
              if (assistantReasoning.length > 0 || ev.signature) {
                sealedReasoning.push({
                  text: assistantReasoning.join(""),
                  ...(ev.signature ? { signature: ev.signature } : {}),
                  ...(ev.id ? { id: ev.id } : {}),
                });
                assistantReasoning = [];
              }
              break;
            case "tool_input_delta":
              markFirstToken();
              await emit({
                type: "message_delta",
                messageId: id,
                delta: {
                  type: "tool_input_json",
                  toolCallId: ev.toolCallId,
                  partialJson: ev.partialJson,
                },
              });
              break;
            case "tool_call": {
              toolCalls.push(ev.toolCall);
              callIds.add(ev.toolCall.id);
              // Transcript/UI: bash_output/kill/stdin only carry job_id — attach
              // the real command so the card is not opaque JSON. Execution still
              // uses `ev.toolCall.input` (job_id only) from `toolCalls`.
              let displayInput = ev.toolCall.input;
              if (JOB_DISPLAY_TOOLS.has(ev.toolCall.name)) {
                displayInput = await attachJobCommandForDisplay(
                  deps.cwd,
                  ev.toolCall.input,
                ).catch(() => ev.toolCall.input);
              }
              // Emit before admit so the host can register pendingWritePaths /
              // turn pre-images before ToolScheduler early-starts an exclusive
              // write. admit-then-emit races: yolo write_file can reach
              // tool_started with an empty pending map → no undo boundary.
              await emit({
                type: "tool_call",
                id: ev.toolCall.id,
                name: ev.toolCall.name,
                input: displayInput,
              });
              // Overlap execution with the rest of the stream (parallel-safe
              // immediately; first exclusive may early-start too).
              toolScheduler?.admit(ev.toolCall);
              break;
            }
            case "usage": {
              // Providers often emit the same usage snapshot twice (chunk + final).
              // Treat each stream event as an absolute snapshot for THIS request,
              // credit only the increase, and pass that delta to onUsage (session
              // sums deltas — never pass the run-cumulative total).
              const snap = {
                input: ev.usage.input ?? 0,
                output: ev.usage.output ?? 0,
                cacheRead: ev.usage.cacheRead ?? 0,
                cacheWrite: ev.usage.cacheWrite ?? 0,
                cacheBreakpoints: ev.usage.cacheBreakpoints ?? 0,
              };
              const dIn = Math.max(0, snap.input - (llmUsage.input || 0));
              const dOut = Math.max(0, snap.output - (llmUsage.output || 0));
              const dCr = Math.max(0, snap.cacheRead - (llmUsage.cacheRead || 0));
              const dCw = Math.max(0, snap.cacheWrite - (llmUsage.cacheWrite || 0));
              const dCb = Math.max(0, snap.cacheBreakpoints - (llmUsage.cacheBreakpoints || 0));
              if (dIn === 0 && dOut === 0 && dCr === 0 && dCw === 0 && dCb === 0) break;
              llmUsage.input = snap.input;
              llmUsage.output = snap.output;
              llmUsage.cacheRead = snap.cacheRead;
              llmUsage.cacheWrite = snap.cacheWrite;
              llmUsage.cacheBreakpoints = snap.cacheBreakpoints;
              totalUsage.input = (totalUsage.input || 0) + dIn;
              totalUsage.output = (totalUsage.output || 0) + dOut;
              totalUsage.cacheRead = (totalUsage.cacheRead || 0) + dCr;
              totalUsage.cacheWrite = (totalUsage.cacheWrite || 0) + dCw;
              // Prefer the latest request's input size.
              // Do not add cacheRead — providers already include cached tokens
              // in `input` (or report them separately without double-billing).
              if (snap.input > 0) lastInputTokens = snap.input;
              if (deps.onUsage) {
                deps.onUsage({
                  input: dIn,
                  output: dOut,
                  cacheRead: dCr,
                  cacheWrite: dCw,
                });
              }
              await emit({ type: "usage", usage: snap });
              break;
            }
            case "error":
              error = ev.message;
              retryAfterMs = ev.retryAfterMs;
              // No further early starts once the stream has failed; calls
              // already running finish and are handled by retryGate.
              toolScheduler?.freeze();
              break;
            case "provider_failover":
              // The fallback chain switched to a backup before any content was
              // produced. Surface it to the host (observational, non-persisted)
              // so a UI can show which provider served the turn and why.
              await emitAux({
                type: "provider_failover",
                from: ev.from,
                to: ev.to,
                reason: ev.reason,
                failureKind: ev.failureKind,
              });
              break;
            case "done":
              finishReason = ev.finishReason;
              break;
          }
          // Steers wait for this stream + tool batch to finish (no mid-stream
          // cut). See session-steer.ts — corrections land at the next turn top.
          // A detected repetition loop ends the stream immediately; the error
          // is surfaced below like any other turn failure.
          if (degenerated) break;
        }
      } catch (err) {
        // User cancel / send-now / mid-stream steer aborts the fetch/SSE —
        // none of these is a turn failure. A steer abort additionally keeps the
        // partial text (handled by the steeredMidStream path below).
        if (deps.signal?.aborted || steerSignal?.aborted || isAbortError(err)) {
          error = null;
          if (steerSignal?.aborted) steeredMidStream = true;
        } else {
          error = (err as Error).message;
          if (llmSpan) tracer.recordError(llmSpan, err as Error);
        }
      }

      // The provider may also have returned cleanly in response to the steer
      // abort (a well-behaved stream stops yielding instead of throwing). Catch
      // that here so the partial text is still salvaged and re-sampled.
      if (!steeredMidStream && steerSignal?.aborted && !deps.signal?.aborted) {
        steeredMidStream = true;
        error = null;
      }
      // Thrown stream errors and the degeneration stop: freeze too.
      if (error) toolScheduler?.freeze();

      if (llmSpan) {
        if (error) tracer.recordError(llmSpan, new Error(error));
 // Record usage info gathered from the stream's usage events.
        llmSpan.attributes["codepilot.usage.input"] = llmUsage.input;
        llmSpan.attributes["codepilot.usage.output"] = llmUsage.output;
        llmSpan.attributes["codepilot.usage.cache_read"] = llmUsage.cacheRead;
        llmSpan.attributes["codepilot.usage.cache_write"] = llmUsage.cacheWrite;
        tracer.end(llmSpan);
      }

 // Persist per-request timing so slow turns are diagnosable from the
 // session log (start / end / duration / time-to-first-token / tokens).
      const finishedAt = Date.now();
      await emit({
        type: "request",
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        model: deps.config.model ?? deps.provider.defaultModel,
        inputTokens: llmUsage.input || undefined,
        outputTokens: llmUsage.output || undefined,
        cacheReadTokens: llmUsage.cacheRead || undefined,
        cacheWriteTokens: llmUsage.cacheWrite || undefined,
        cacheBreakpoints: llmUsage.cacheBreakpoints || undefined,
        ok: !error && !deps.signal?.aborted,
      });
      return { error, retryAfterMs, callIds, steeredMidStream };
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
