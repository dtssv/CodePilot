// Single provider stream consumption for one attempt. Kept separate from the
// retry/sealing state machine so stream-event handling has explicit inputs and
// outputs instead of a large nested closure.

import { applyContextTransform } from "@codepilot/context/contextTransform.js";
import { detectOutputIssue } from "@codepilot/context/textDegeneration.js";
import { getTracer } from "@codepilot/telemetry/telemetry.js";
import { DEFAULT_FETCH_MAX_RETRIES } from "@codepilot/providers/retry.js";
import type { ProviderFailureKind, ProviderMessage, ProviderToolDef } from "@codepilot/contracts/chatProvider.js";
import { boundWireModel } from "../providerCall.js";
import { JOB_DISPLAY_TOOLS } from "@codepilot/toolkernel/jobDisplay.js";
import { invocationForTool } from "@codepilot/toolkernel/toolInvocation.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import { streamOnce } from "../streamOnce.js";
import { fingerprintProviderCalls } from "@codepilot/providers/requestFingerprint.js";
import { isAbortError } from "../agent-barrier.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";
import type { ToolScheduler } from "../toolScheduler.js";
import type { InputPrepermission } from "./inputPrepermission.js";
import { persistRequestInputManifest } from "./requestInputManifest.js";
import {
  applyUsageSnapshot,
  buildRequestEvent,
  emptyRequestUsage,
  type RequestUsage,
} from "./streamAccounting.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";
export type SealedReasoning = { text: string; signature?: string; id?: string };

interface StreamTurnState {
  assistantText: string[];
  assistantReasoning: string[];
  sealedReasoning: SealedReasoning[];
  toolCalls: ToolUseBlock[];
  totalUsage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  lastInputTokens: number;
}

interface StreamTurnParams {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  providerMessages: ProviderMessage[];
  providerTools: ProviderToolDef[];
  liveContext: string;
  lockToolsThisTurn: boolean;
  wrapUpTrailingUser?: string;
  disableReasoning?: boolean;
  providerOnlyTrailingCount: number;
  systemNoticeIds?: readonly string[];
  toolScheduler: ToolScheduler | null;
  state: StreamTurnState;
  inputPrepermission?: InputPrepermission;
}

interface StreamTurnResult {
  error: string | null;
  failureKind?: ProviderFailureKind;
  retryAfterMs?: number;
  callIds: Set<string>;
  steeredMidStream: boolean;
  finishReason: string;
  /** True when the provider emitted a terminal done event carrying finishReason. */
  finishReasonObserved: boolean;
  sendMessages: ProviderMessage[];
  lastInputTokens: number;
  usage: RequestUsage;
}

/** Consume one provider stream, emitting live deltas and the durable per-request
 * timing record. The accumulator is shared with the retry loop; this function
 * only mutates it through the explicit `state` object. */
/** Partial tool-call input streams through as JSON fragments for the UI;
 * execution never consumes these — the sealed tool_call carries the final
 * input. */
async function emitToolInputDelta(
  ev: { toolCallId: string; partialJson: string; toolName?: string },
  id: string,
  emit: (e: Event) => Promise<void>,
): Promise<void> {
  await emit({
    type: "message_delta",
    messageId: id,
    delta: {
      type: "tool_input_json",
      toolCallId: ev.toolCallId,
      partialJson: ev.partialJson,
      ...(ev.toolName !== undefined ? { toolName: ev.toolName } : {}),
    },
  });
}

/** Reasoning streams live for the UI and are accumulated so the final
 * assistant `message` can persist a `reasoning` block (transcript / export).
 * They are NOT folded into assistantText — the visible answer / tool calls
 * are what the loop acts on. */
async function accumulateReasoningDelta(
  state: { assistantReasoning: string[] },
  ev: { text: string },
  id: string,
  emit: (e: Event) => Promise<void>,
): Promise<void> {
  state.assistantReasoning.push(ev.text);
  await emit({
    type: "message_delta",
    messageId: id,
    delta: { type: "reasoning", text: ev.text },
  });
}

/** The provider sealed the thinking block streamed so far: keep it as its
 * own reasoning block (with signature) instead of merging it into the
 * unsigned tail. */
function sealThinkingBlock(
  state: {
    assistantReasoning: string[];
    sealedReasoning: { text: string; signature?: string; id?: string }[];
  },
  ev: { signature?: string; id?: string },
): void {
  if (state.assistantReasoning.length === 0 && !ev.signature) return;
  state.sealedReasoning.push({
    text: state.assistantReasoning.join(""),
    ...(ev.signature ? { signature: ev.signature } : {}),
    ...(ev.id ? { id: ev.id } : {}),
  });
  state.assistantReasoning.length = 0;
}

/** Retry reporter for one provider stream: forwards the adapter's retry
 * schedule as a host-only aux event, defaulting the ceiling from the
 * provider's own retry policy. */
function makeRetryReporter(
  deps: AgentDeps,
  emitAux: (e: Event) => Promise<void> | void,
): (info: { attempt: number; maxAttempts?: number; delayMs: number; reason: string }) => void {
  return (info) => {
    void emitAux({
      type: "retry",
      attempt: info.attempt,
      maxAttempts: info.maxAttempts ?? deps.provider.maxRetries ?? DEFAULT_FETCH_MAX_RETRIES,
      delayMs: info.delayMs,
      reason: info.reason,
    });
  };
}

/** Plugin context transform (source-safe): a plugin may prune / window /
 * inject-memory into what the model sees for THIS request only. Runs on a
 * copy, after the consistency check (which validates CodePilot's own
 * view), validated + fail-soft so a bad transform never sends a malformed
 * request. The persisted transcript is untouched. */
async function resolveSendMessages(
  deps: AgentDeps,
  providerMessages: Parameters<typeof applyContextTransform>[0],
  emitAux: (e: Event) => Promise<void> | void,
): ReturnType<typeof applyContextTransform> {
  return applyContextTransform(
    providerMessages,
    deps.contextTransform,
    (reason) =>
      void emitAux(withRecoveryHint({
        type: "error",
        message: `context transform ignored — ${reason}`,
        recoverable: true,
      })),
  );
}

/** Live degeneration guard: inspects the accumulating assistant text every
 * few KB (cheap) and reports a phrase-repetition finding once periodicity is
 * near-total. The bias toward not interrupting is deliberate — true
 * degeneration is almost perfectly periodic while legitimate repetitive
 * output (tables, code) is only approximately so, so the floor applies
 * whenever no explicit threshold is configured. State is the last-checked
 * text length, private per request. */
function createDegenerationGuard(cfg: AgentDeps["config"]["degeneration"]): {
  inspect(text: string): { unit: string; repeats: number; soFarLen: number } | undefined;
} {
  const enabled = cfg?.enabled !== false;
  const checkEvery = cfg?.checkEveryChars ?? 2_000;
  const threshold = cfg?.threshold ?? 0.98;
  let checkedAt = 0;
  return {
    inspect(text) {
      const soFarLen = text.length;
      if (!enabled || soFarLen - checkedAt < checkEvery) return undefined;
      checkedAt = soFarLen;
      const rep = detectOutputIssue(text, "phrase", {
        windowChars: cfg?.windowChars,
        maxPeriod: cfg?.maxPeriod,
        minRepeats: cfg?.minRepeats,
        threshold,
      });
      if (!rep || rep.mode !== "phrase") return undefined;
      return { unit: rep.unit, repeats: rep.repeats, soFarLen };
    },
  };
}

/** One telemetry child span per provider stream attempt (no-op when the
 * tracer is disabled); attribute vocabulary follows the gen-ai semantic
 * conventions plus the request's message/tool cardinality. */
function startProviderStreamSpan(
  deps: AgentDeps,
  configuredRequestModel: string,
  messageCount: number,
  toolCount: number,
): ReturnType<ReturnType<typeof getTracer>["startSpan"]> | undefined {
  const tracer = getTracer();
  if (!tracer.enabled) return undefined;
  return tracer.startSpan(`chat ${configuredRequestModel}`, {
    parentSpanId: deps.parentSpan?.spanId,
    attributes: {
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": deps.provider.name,
      "gen_ai.request.model": configuredRequestModel,
      "codepilot.message_count": messageCount,
      "codepilot.tool_count": toolCount,
    },
    kind: 3, // client
  });
}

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
    providerOnlyTrailingCount,
    systemNoticeIds,
    toolScheduler,
    state,
    inputPrepermission,
  } = params;
  const callIds = new Set<string>();
  let error: string | null = null;
  let failureKind: ProviderFailureKind | undefined;
  let retryAfterMs: number | undefined;
  let steeredMidStream = false;
  let finishReason = "stop";
  let finishReasonObserved = false;
  let servedByProvider: string | undefined;
  let servedByModel: string | undefined;
  // Snapshot the steer signal for THIS request. The host may rotate the
  // underlying controller after a steer is consumed, so each request reads
  // the current one.
  const steerSignal = deps.getSteerSignal?.();
 // Live degeneration guard: abort the stream when accumulating text goes
 // periodic (a weak model looping one clause), re-checked every few KB to stay
 // cheap. Thresholds configurable via `degeneration.*`; can be disabled.
  const degenGuard = createDegenerationGuard(deps.config.degeneration);
 // Per-request timing (persisted as a `request` event for diagnostics).
  const startedAt = Date.now();
  let ttftMs: number | undefined;
  const markFirstToken = (): void => {
    if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
  };
 // Telemetry: one child span per provider stream (no-op when disabled).
  const tracer = getTracer();
  const configuredRequestModel = boundWireModel(deps, deps.provider);
  const llmSpan = startProviderStreamSpan(deps, configuredRequestModel, providerMessages.length, providerTools.length);
  const llmUsage = emptyRequestUsage();
  const onRetry = makeRetryReporter(deps, emitAux);

  await emitAux({ type: "activity", phase: "model", since: startedAt });
  const sendMessages = await resolveSendMessages(deps, providerMessages, emitAux);
  let degenerated = false;
 // Captured inside streamOnce at stream initiation; survives the try boundary
 // so the durable request row carries it even when the stream errors.
  let wireFingerprint: string | undefined;
  try {
    for await (const ev of streamOnce(deps.provider, deps, sendMessages, providerTools, id, {
      liveContext,
      onRetry,
      onRateLimit: deps.onRateLimit,
      onWireRequest: async (opts, provenance) => {
        wireFingerprint = fingerprintProviderCalls([opts], deps.cwd)[0];
        if (!wireFingerprint) return;
        await persistRequestInputManifest({
          deps,
          emit,
          wireRequest: opts,
          provenance,
          preTransformMessages: providerMessages,
          providerOnlyTrailingCount,
          inputFingerprint: wireFingerprint,
        });
      },
      toolChoice: lockToolsThisTurn ? "none" : undefined,
      steerSignal,
      trailingUser: wrapUpTrailingUser,
      disableReasoning: params.disableReasoning,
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
          const repHit = degenGuard.inspect(state.assistantText.join(""));
          if (repHit) {
            // Say "stopped", not "aborted": this is a deliberate
            // non-transient stop, and the transient-error classifier keys
            // off words like "aborted" to decide whether to retry.
            error =
              `output degenerated into a repeating loop ` +
              `(${JSON.stringify(repHit.unit.slice(0, 40))}×${repHit.repeats}) — stopped`;
            degenerated = true;
            // Telemetry for tuning thresholds / spotting false positives.
            await emitAux({
              type: "degeneration",
              action: "stopped",
              unit: repHit.unit.slice(0, 40),
              repeats: repHit.repeats,
              soFarLen: repHit.soFarLen,
            });
          }
          break;
        }
        case "thinking_delta":
          markFirstToken();
          await accumulateReasoningDelta(state, ev, id, emit);
          break;
        case "thinking_block":
          sealThinkingBlock(state, ev);
          break;
        case "tool_input_delta":
          markFirstToken();
          await emitToolInputDelta(ev, id, emit);
          inputPrepermission?.feed(ev.toolCallId, ev.toolName, ev.partialJson);
          break;
        case "tool_call": {
          state.toolCalls.push(ev.toolCall);
          callIds.add(ev.toolCall.id);
          // Transcript/UI: bash_output/kill/stdin only carry job_id — attach
          // the real command so the card is not opaque JSON. Execution still
          // uses `ev.toolCall.input` (job_id only) from `toolCalls`.
          let displayInput = ev.toolCall.input;
          if (JOB_DISPLAY_TOOLS.has(ev.toolCall.name) && deps.displayJobInput) {
            displayInput = await deps
              .displayJobInput(deps.cwd, ev.toolCall.input)
              .catch(() => ev.toolCall.input);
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
        case "native_compaction": {
          // Server-side compaction: the window is adopted by the session, not
          // the loop. Coverage is the send-view length at stream time — the
          // server compacted exactly the input we sent, so the window stands
          // for that prefix and nothing else.
          deps.onNativeCompaction?.(ev.item, sendMessages.length);
          break;
        }
        case "usage": {
          // Providers/gateways may stream cumulative usage frames on every
          // chunk. Fold them into this request's accumulator here; the durable
          // transcript gets exactly one final usage row after the stream ends.
          applyUsageSnapshot(state, llmUsage, ev.usage);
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
        case "provider_capability_degraded":
          // The capability wrapper degraded part of the outbound request.
          // Observational, non-persisted — hosts surface it so a swallowed
          // image is never indistinguishable from a never-sent one.
          await emitAux({
            type: "provider_capability_degraded",
            capability: ev.capability,
            detail: ev.detail,
            ...(ev.model ? { model: ev.model } : {}),
          });
          break;
        case "done":
          finishReason = ev.finishReason;
          finishReasonObserved = true;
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
  if (!error && finishReasonObserved && /^content[_-]?filter$/i.test(finishReason)) {
    error = `provider content policy stopped the response (finish reason: ${finishReason})`;
    failureKind = "content_policy";
    toolScheduler?.freeze();
  }

  if (llmSpan) {
    if (error) tracer.recordError(llmSpan, new Error(error));
 // Record usage info gathered from the stream's usage events.
    llmSpan.attributes["gen_ai.usage.input_tokens"] = llmUsage.input;
    llmSpan.attributes["gen_ai.usage.output_tokens"] = llmUsage.output;
    llmSpan.attributes["gen_ai.usage.cache_read.input_tokens"] = llmUsage.cacheRead;
    llmSpan.attributes["gen_ai.usage.cache_write.input_tokens"] = llmUsage.cacheWrite;
    llmSpan.attributes["gen_ai.response.finish_reasons"] = [finishReason];
    if (llmUsage.costUSD !== undefined) llmSpan.attributes["codepilot.usage.cost_usd"] = llmUsage.costUSD;
    if (ttftMs !== undefined) llmSpan.attributes["gen_ai.response.time_to_first_chunk"] = ttftMs / 1000;
    tracer.end(llmSpan);
  }

 // Persist per-request timing so slow turns are diagnosable from the
 // session log (start / end / duration / time-to-first-token / tokens).
  const finishedAt = Date.now();
  if (
    llmUsage.input !== 0 ||
    llmUsage.output !== 0 ||
    llmUsage.cacheRead !== 0 ||
    llmUsage.cacheWrite !== 0 ||
    llmUsage.cacheBreakpoints !== 0 ||
    (llmUsage.costUSD ?? 0) !== 0
  ) {
    // One row per provider request, carrying the final cumulative snapshot.
    // Intermediate gateway frames are not durable rows: they would render as
    // dozens of zero-cache "metrics" cards and be summed as if they were
    // independent requests. Host/cache accounting likewise runs once here:
    // progressive frames often omit cacheRead until the final frame, so
    // forwarding them as independent deltas fabricates cache misses.
    deps.onUsage?.({
      input: llmUsage.input,
      output: llmUsage.output,
      cacheRead: llmUsage.cacheRead,
      cacheWrite: llmUsage.cacheWrite,
      ...(llmUsage.costUSD !== undefined ? { costUSD: llmUsage.costUSD } : {}),
    });
    await emit({
      type: "usage",
      usage: { ...llmUsage },
      model: servedByModel ?? configuredRequestModel,
    });
  }
  await emit(buildRequestEvent({
    startedAt,
    finishedAt,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    model: servedByModel ?? configuredRequestModel,
    ...(servedByProvider ? { provider: servedByProvider } : {}),
    usage: llmUsage,
    ...(wireFingerprint ? { inputFingerprint: wireFingerprint } : {}),
    ...(llmSpan ? { traceId: llmSpan.traceId, spanId: llmSpan.spanId } : {}),
    ok: !error && !deps.signal?.aborted,
    ...(systemNoticeIds ? { systemNoticeIds } : {}),
    ...(error ? { error } : {}),
    ...(failureKind ? { failureKind } : {}),
  }));
  return {
    error,
    failureKind,
    retryAfterMs,
    callIds,
    steeredMidStream,
    finishReason,
    finishReasonObserved,
    sendMessages,
    lastInputTokens: state.lastInputTokens,
    usage: { ...llmUsage },
  };
}


