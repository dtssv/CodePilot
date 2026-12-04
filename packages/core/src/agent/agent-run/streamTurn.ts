// Single provider stream consumption for one attempt. Kept separate from the
// retry/sealing state machine so stream-event handling has explicit inputs and
// outputs instead of a large nested closure.

import { applyContextTransform } from "../../compaction/contextTransform.js";
import { detectOutputIssue } from "../../compaction/textDegeneration.js";
import { getTracer } from "../../telemetry/telemetry.js";
import { DEFAULT_FETCH_MAX_RETRIES } from "../../providers/retry.js";
import type { ProviderFailureKind, ProviderMessage, ProviderToolDef } from "../../providers/types.js";
import { resolveWireModel } from "../../providers/virtualModels.js";
import { attachJobCommandForDisplay, JOB_DISPLAY_TOOLS } from "../../tools/bashJobs.js";
import { invocationForTool } from "../../tools/toolInvocation.js";
import type { Event, ToolUseBlock } from "../../types.js";
import { streamOnce } from "../agent-messages.js";
import { isAbortError } from "../agent-barrier.js";
import type { AgentDeps } from "../agent-types.js";
import type { ToolScheduler } from "../toolScheduler.js";
export type SealedReasoning = { text: string; signature?: string; id?: string };

export interface StreamTurnState {
  assistantText: string[];
  assistantReasoning: string[];
  sealedReasoning: SealedReasoning[];
  toolCalls: ToolUseBlock[];
  totalUsage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  lastInputTokens: number;
}

export interface StreamTurnParams {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  providerMessages: ProviderMessage[];
  providerTools: ProviderToolDef[];
  liveContext: string;
  lockToolsThisTurn: boolean;
  wrapUpTrailingUser?: string;
  systemNoticeIds?: readonly string[];
  toolScheduler: ToolScheduler | null;
  state: StreamTurnState;
}

export interface StreamTurnResult {
  error: string | null;
  failureKind?: ProviderFailureKind;
  retryAfterMs?: number;
  callIds: Set<string>;
  steeredMidStream: boolean;
  finishReason: string;
  sendMessages: ProviderMessage[];
  lastInputTokens: number;
}

/** Consume one provider stream, emitting live deltas and the durable per-request
 * timing record. The accumulator is shared with the retry loop; this function
 * only mutates it through the explicit `state` object. */
export async function streamProviderTurn(
  id: string,
  params: StreamTurnParams,
): Promise<StreamTurnResult> {
  const {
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
    state,
  } = params;
  const callIds = new Set<string>();
  let error: string | null = null;
  let failureKind: ProviderFailureKind | undefined;
  let retryAfterMs: number | undefined;
  let steeredMidStream = false;
  let finishReason = "stop";
  let servedByProvider: string | undefined;
  let servedByModel: string | undefined;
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
          "codepilot.model": resolveWireModel(deps.config, deps.provider.defaultModel),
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
  const sendMessages = applyContextTransform(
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
          state.assistantText.push(ev.text);
          await emit({
            type: "message_delta",
            messageId: id,
            delta: { type: "text", text: ev.text },
          });
          // Abort a runaway phrase-repetition loop before it exhausts the
          // output budget. Checked only every few KB of new text, and only
          // when the guard is enabled.
          const soFarLen = state.assistantText.reduce((n, s) => n + s.length, 0);
          if (degenEnabled && soFarLen - repetitionCheckedAt >= REPETITION_CHECK_EVERY) {
            repetitionCheckedAt = soFarLen;
            const rep = detectOutputIssue(state.assistantText.join(""), "phrase", {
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
          state.assistantReasoning.push(ev.text);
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
          if (state.assistantReasoning.length > 0 || ev.signature) {
            state.sealedReasoning.push({
              text: state.assistantReasoning.join(""),
              ...(ev.signature ? { signature: ev.signature } : {}),
              ...(ev.id ? { id: ev.id } : {}),
            });
            state.assistantReasoning.length = 0;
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
          state.toolCalls.push(ev.toolCall);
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
            invocation: invocationForTool(deps.tools.get(ev.toolCall.name)),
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
          state.totalUsage.input = (state.totalUsage.input || 0) + dIn;
          state.totalUsage.output = (state.totalUsage.output || 0) + dOut;
          state.totalUsage.cacheRead = (state.totalUsage.cacheRead || 0) + dCr;
          state.totalUsage.cacheWrite = (state.totalUsage.cacheWrite || 0) + dCw;
          // Prefer the latest request's input size.
          // Do not add cacheRead — providers already include cached tokens
          // in `input` (or report them separately without double-billing).
          if (snap.input > 0) state.lastInputTokens = snap.input;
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
          failureKind = ev.failureKind;
          retryAfterMs = ev.retryAfterMs;
          // No further early starts once the stream has failed; calls
          // already running finish and are handled by retryGate.
          toolScheduler?.freeze();
          break;
        case "provider_failover":
          // The fallback chain switched to a backup before any content was
          // produced. Surface it to the host (observational, non-persisted)
          // so a UI can show which provider served the turn and why.
          servedByProvider = ev.to;
          servedByModel = ev.model;
          await emitAux({
            type: "provider_failover",
            from: ev.from,
            to: ev.to,
            reason: ev.reason,
            failureKind: ev.failureKind,
            ...(ev.model ? { model: ev.model } : {}),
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
    model: servedByModel ?? resolveWireModel(deps.config, deps.provider.defaultModel),
    ...(servedByProvider ? { provider: servedByProvider } : {}),
    inputTokens: llmUsage.input || undefined,
    outputTokens: llmUsage.output || undefined,
    cacheReadTokens: llmUsage.cacheRead || undefined,
    cacheWriteTokens: llmUsage.cacheWrite || undefined,
    cacheBreakpoints: llmUsage.cacheBreakpoints || undefined,
    ok: !error && !deps.signal?.aborted,
    ...(systemNoticeIds && systemNoticeIds.length > 0 ? { systemNoticeIds: [...systemNoticeIds] } : {}),
    ...(error && failureKind ? { failureKind } : {}),
  });
  return { error, failureKind, retryAfterMs, callIds, steeredMidStream, finishReason, sendMessages, lastInputTokens: state.lastInputTokens };
}


