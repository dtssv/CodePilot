// Single provider stream consumption for one attempt. Kept separate from the
// retry/sealing state machine so stream-event handling has explicit inputs and
// outputs instead of a large nested closure.

import { applyContextTransform } from "@codepilot/context/contextTransform.js";
import { detectOutputIssue } from "@codepilot/context/textDegeneration.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { ProviderFailureKind, ProviderMessage, ProviderToolDef, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";
import type { Event } from "@codepilot/contracts/events.js";
import { CERTIFICATE_FIX_HINT, classifyProviderError, formatProviderError, isCertificateFailure } from "@codepilot/contracts/provider.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { JOB_DISPLAY_TOOLS } from "@codepilot/kernel/jobDisplay.js";
import { invocationForTool } from "@codepilot/kernel/toolInvocation.js";
import { fingerprintProviderCalls } from "@codepilot/providers/requestFingerprint.js";
import { DEFAULT_FETCH_MAX_RETRIES } from "@codepilot/providers/retry.js";
import { getTracer } from "@codepilot/telemetry/telemetry.js";
import { isAbortError } from "../agentBarrier.js";
import { selectRetainedUserMessages } from "../agentMessages.js";
import { boundProviderProvenance, boundWireModel } from "../providerCall.js";
import { streamOnce, type WireRequestProvenance } from "../streamOnce.js";
import type { ToolScheduler } from "../toolScheduler.js";
import type { ExecLedger } from "./execLedger.js";
import type { InputPrepermission } from "./inputPrepermission.js";
import { persistRequestInputManifest } from "./requestInputManifest.js";
import { applyUsageSnapshot, buildRequestEvent, emptyRequestUsage, type RequestUsage } from "./streamAccounting.js";
export type SealedReasoning = {
  text: string;
  signature?: string | undefined;
  id?: string | undefined;
};

interface StreamTurnState {
  assistantText: string[];
  assistantReasoning: string[];
  sealedReasoning: SealedReasoning[];
  toolCalls: ToolUseBlock[];
  totalUsage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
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
  wrapUpTrailingUser?: string | undefined;
  disableReasoning?: boolean | undefined;
  providerOnlyTrailingCount: number;
  systemNoticeIds?: readonly string[] | undefined;
  toolScheduler: ToolScheduler | null;
  state: StreamTurnState;
  inputPrepermission?: InputPrepermission | undefined;
  execLedger?: ExecLedger | undefined;
}

interface StreamTurnResult {
  error: string | null;
  failureKind?: ProviderFailureKind | undefined;
  retryAfterMs?: number | undefined;
  callIds: Set<string>;
  steeredMidStream: boolean;
  finishReason: string;
  /** True when the provider emitted a terminal done event carrying finishReason. */
  finishReasonObserved: boolean;
  sendMessages: ProviderMessage[];
  lastInputTokens: number;
  usage: RequestUsage;
  provenance: import("../providerCall.js").BoundProviderProvenance;
}

/** Consume one provider stream, emitting live deltas and the durable per-request
 * timing record. The accumulator is shared with the retry loop; this function
 * only mutates it through the explicit `state` object. */
/** Partial tool-call input streams through as JSON fragments for the UI;
 * execution never consumes these — the sealed tool_call carries the final
 * input. */
async function emitToolInputDelta(
  ev: {
    toolCallId: string;
    partialJson: string;
    toolName?: string | undefined;
  },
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
    sealedReasoning: {
      text: string;
      signature?: string | undefined;
      id?: string | undefined;
    }[];
  },
  ev: { signature?: string | undefined; id?: string | undefined },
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
): (info: { attempt: number; maxAttempts?: number | undefined; delayMs: number; reason: string }) => void {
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
      void emitAux(
        withRecoveryHint({
          type: "error",
          message: `context transform ignored — ${reason}`,
          recoverable: true,
        }),
      ),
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

/** Consume one text delta: persist, emit, and check the degeneration guard. */
async function handleTextDeltaEvent(args: {
  ev: Extract<StreamEvent, { kind: "text_delta" }>;
  id: string;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  state: StreamTurnState;
  degenGuard: ReturnType<typeof createDegenerationGuard>;
  markFirstToken: () => void;
}): Promise<{ error: string | undefined; degenerated: boolean }> {
  const { ev, id, emit, emitAux, state, degenGuard, markFirstToken } = args;
  let error: string | undefined;
  let degenerated = false;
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
    error = `output degenerated into a repeating loop (${JSON.stringify(repHit.unit.slice(0, 40))}×${repHit.repeats}) — stopped`;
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
  return { error, degenerated };
}

/** Record one streamed tool call and emit its transcript/UI row before it is
 * admitted to the scheduler. */
async function handleToolCallEvent(args: {
  ev: Extract<StreamEvent, { kind: "tool_call" }>;
  id: string;
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  state: StreamTurnState;
  callIds: Set<string>;
  toolScheduler: ToolScheduler | null;
  execLedger: ExecLedger | undefined;
}): Promise<void> {
  const { ev, id, deps, emit, state, callIds, toolScheduler, execLedger } = args;
  execLedger?.bind(ev.toolCall, id, state.toolCalls.length);
  state.toolCalls.push(ev.toolCall);
  callIds.add(ev.toolCall.id);
  // Transcript/UI: bash_output/kill/stdin only carry job_id — attach
  // the real command so the card is not opaque JSON. Execution still
  // uses `ev.toolCall.input` (job_id only) from `toolCalls`.
  let displayInput = ev.toolCall.input;
  if (JOB_DISPLAY_TOOLS.has(ev.toolCall.name) && deps.displayJobInput) {
    displayInput = await deps.displayJobInput(deps.cwd, ev.toolCall.input).catch(() => ev.toolCall.input);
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
}

/** Surface a provider failover to the host and report who served the turn. */
async function emitProviderFailoverEvent(
  ev: Extract<StreamEvent, { kind: "provider_failover" }>,
  emitAux: (e: Event) => Promise<void>,
): Promise<{ provider: string; model: string | undefined }> {
  // The fallback chain switched to a backup before any content was
  // produced. Surface it to the host (observational, non-persisted)
  // so a UI can show which provider served the turn and why.
  await emitAux({
    type: "provider_failover",
    from: ev.from,
    to: ev.to,
    reason: ev.reason,
    failureKind: ev.failureKind,
    ...(ev.model ? { model: ev.model } : {}),
    ...(ev.requestedModel ? { requestedModel: ev.requestedModel } : {}),
    ...(ev.actualModel ? { actualModel: ev.actualModel } : {}),
  });
  return { provider: ev.to, model: ev.model };
}

/** Surface a capability degradation notice to the host. */
async function emitCapabilityDegradedEvent(
  ev: Extract<StreamEvent, { kind: "provider_capability_degraded" }>,
  emitAux: (e: Event) => Promise<void>,
): Promise<void> {
  // The capability wrapper degraded part of the outbound request.
  // Observational, non-persisted — hosts surface it so a swallowed
  // image is never indistinguishable from a never-sent one.
  await emitAux({
    type: "provider_capability_degraded",
    capability: ev.capability,
    detail: ev.detail,
    ...(ev.model ? { model: ev.model } : {}),
  });
}

/** Classify a thrown stream error into the turn's failure state. */
function classifyStreamCatchError(args: {
  err: unknown;
  deps: AgentDeps;
  steerSignal: AbortSignal | undefined;
  tracer: ReturnType<typeof getTracer>;
  llmSpan: ReturnType<typeof startProviderStreamSpan>;
  failureKind: ProviderFailureKind | undefined;
}): {
  error: string | null;
  failureKind: ProviderFailureKind | undefined;
  steeredMidStream: boolean;
} {
  const { err, deps, steerSignal, tracer, llmSpan } = args;
  // User cancel / send-now / mid-stream steer aborts the fetch/SSE —
  // none of these is a turn failure. A steer abort additionally keeps the
  // partial text (handled by the steeredMidStream path below).
  if (deps.signal?.aborted || steerSignal?.aborted || isAbortError(err)) {
    return {
      error: null,
      failureKind: args.failureKind,
      steeredMidStream: steerSignal?.aborted === true,
    };
  }
  let error = formatProviderError(err);
  let failureKind = classifyProviderError(err);
  if (isCertificateFailure(err)) {
    failureKind = "fatal";
    error = `${error}. ${CERTIFICATE_FIX_HINT}`;
  }
  if (llmSpan) tracer.recordError(llmSpan, err as Error);
  return { error, failureKind, steeredMidStream: false };
}

/** Emit the per-request usage row and durable timing record. */
async function emitRequestAccounting(args: {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  llmUsage: RequestUsage;
  startedAt: number;
  ttftMs: number | undefined;
  model: string;
  servedByProvider: string | undefined;
  wireFingerprint: string | undefined;
  llmSpan: ReturnType<typeof startProviderStreamSpan>;
  error: string | null;
  failureKind: ProviderFailureKind | undefined;
  systemNoticeIds: readonly string[] | undefined;
}): Promise<void> {
  const { deps, emit, llmUsage, startedAt, ttftMs, model, servedByProvider, wireFingerprint, llmSpan, error, failureKind, systemNoticeIds } = args;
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
      model,
    });
  }
  await emit(
    buildRequestEvent({
      startedAt,
      finishedAt,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      model,
      ...(servedByProvider ? { provider: servedByProvider } : {}),
      usage: llmUsage,
      ...(wireFingerprint ? { inputFingerprint: wireFingerprint } : {}),
      ...(llmSpan ? { traceId: llmSpan.traceId, spanId: llmSpan.spanId } : {}),
      ok: !error && !deps.signal?.aborted,
      ...(systemNoticeIds ? { systemNoticeIds } : {}),
      ...(error ? { error } : {}),
      ...(failureKind ? { failureKind } : {}),
    }),
  );
}

interface StreamSignals {
  error: string | null;
  failureKind: ProviderFailureKind | undefined;
  retryAfterMs: number | undefined;
  finishReason: string;
  finishReasonObserved: boolean;
  servedByProvider: string | undefined;
  servedByModel: string | undefined;
  degenerated: boolean;
}

/** Apply one streamed provider event to the attempt's accumulators. */
async function applyStreamEvent(args: {
  ev: StreamEvent;
  id: string;
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  emitAux: (e: Event) => Promise<void>;
  state: StreamTurnState;
  callIds: Set<string>;
  toolScheduler: ToolScheduler | null;
  execLedger: ExecLedger | undefined;
  inputPrepermission: InputPrepermission | undefined;
  llmUsage: RequestUsage;
  degenGuard: ReturnType<typeof createDegenerationGuard>;
  markFirstToken: () => void;
  nativeCoverage: number;
  sendMessages: readonly ProviderMessage[];
  signals: StreamSignals;
}): Promise<void> {
  const {
    ev,
    id,
    deps,
    emit,
    emitAux,
    state,
    callIds,
    toolScheduler,
    execLedger,
    inputPrepermission,
    llmUsage,
    degenGuard,
    markFirstToken,
    nativeCoverage,
    sendMessages,
    signals,
  } = args;
  switch (ev.kind) {
    case "text_delta": {
      const delta = await handleTextDeltaEvent({
        ev,
        id,
        emit,
        emitAux,
        state,
        degenGuard,
        markFirstToken,
      });
      if (delta.error !== undefined) signals.error = delta.error;
      if (delta.degenerated) signals.degenerated = true;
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
    case "tool_call":
      await handleToolCallEvent({
        ev,
        id,
        deps,
        emit,
        state,
        callIds,
        toolScheduler,
        execLedger,
      });
      break;
    case "usage":
      // Providers/gateways may stream cumulative usage frames on every
      // chunk. Fold them into this request's accumulator here; the durable
      // transcript gets exactly one final usage row after the stream ends.
      applyUsageSnapshot(state, llmUsage, ev.usage);
      break;
    case "error":
      signals.error = ev.message;
      signals.failureKind = ev.failureKind;
      signals.retryAfterMs = ev.retryAfterMs;
      // No further early starts once the stream has failed; calls
      // already running finish and are handled by retryGate.
      toolScheduler?.freeze();
      break;
    case "provider_failover": {
      const failover = await emitProviderFailoverEvent(ev, emitAux);
      signals.servedByProvider = failover.provider;
      signals.servedByModel = failover.model;
      break;
    }
    case "provider_capability_degraded":
      await emitCapabilityDegradedEvent(ev, emitAux);
      break;
    case "native_compaction":
      // Server-side compaction: the session validates and adopts the opaque
      // item as the replacement prefix; the loop itself stays observation-only.
      deps.onNativeCompaction?.(ev.item, nativeCoverage, selectRetainedUserMessages(sendMessages));
      break;
    case "done":
      signals.finishReason = ev.finishReason;
      signals.finishReasonObserved = true;
      break;
  }
}

/** Build the streamOnce options for one provider request. */
function buildStreamOnceExtra(args: {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  providerMessages: ProviderMessage[];
  providerOnlyTrailingCount: number;
  liveContext: string;
  onRetry: ReturnType<typeof makeRetryReporter>;
  lockToolsThisTurn: boolean;
  steerSignal: AbortSignal | undefined;
  wrapUpTrailingUser: string | undefined;
  disableReasoning: boolean | undefined;
  setWireFingerprint: (fingerprint: string | undefined) => void;
}): NonNullable<Parameters<typeof streamOnce>[5]> {
  const {
    deps,
    emit,
    providerMessages,
    providerOnlyTrailingCount,
    liveContext,
    onRetry,
    lockToolsThisTurn,
    steerSignal,
    wrapUpTrailingUser,
    disableReasoning,
    setWireFingerprint,
  } = args;
  return {
    liveContext,
    onRetry,
    onRateLimit: deps.onRateLimit,
    onWireRequest: async (opts: StreamChatOptions, provenance: WireRequestProvenance) => {
      deps.onWireRequestSent?.({
        tools: opts.tools,
        systemPrompt: opts.systemPrompt,
        systemPromptBlocks: opts.systemPromptBlocks,
        messages: opts.messages,
      });
      const wireFingerprint = fingerprintProviderCalls([opts], deps.cwd)[0];
      setWireFingerprint(wireFingerprint);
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
    disableReasoning,
  };
}

export async function streamProviderTurn(id: string, params: StreamTurnParams): Promise<StreamTurnResult> {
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
  let steeredMidStream = false;
  const signals: StreamSignals = {
    error: null,
    failureKind: undefined,
    retryAfterMs: undefined,
    finishReason: "stop",
    finishReasonObserved: false,
    servedByProvider: undefined,
    servedByModel: undefined,
    degenerated: false,
  };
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
  // Captured inside streamOnce at stream initiation; survives the try boundary
  // so the durable request row carries it even when the stream errors.
  let wireFingerprint: string | undefined;
  const streamOptions = buildStreamOnceExtra({
    deps,
    emit,
    providerMessages,
    providerOnlyTrailingCount,
    liveContext,
    onRetry,
    lockToolsThisTurn,
    steerSignal,
    wrapUpTrailingUser,
    disableReasoning: params.disableReasoning,
    setWireFingerprint: (fingerprint) => {
      wireFingerprint = fingerprint;
    },
  });
  try {
    for await (const ev of streamOnce(deps.provider, deps, sendMessages, providerTools, id, streamOptions)) {
      if (deps.signal?.aborted) break;
      if (steerSignal?.aborted) {
        steeredMidStream = true;
        break;
      }
      await applyStreamEvent({
        ev,
        id,
        deps,
        emit,
        emitAux,
        state,
        callIds,
        toolScheduler,
        execLedger: params.execLedger,
        inputPrepermission,
        llmUsage,
        degenGuard,
        markFirstToken,
        nativeCoverage: sendMessages.length,
        sendMessages,
        signals,
      });
      // Steers wait for this stream + tool batch to finish (no mid-stream
      // cut). See session-steer.ts — corrections land at the next turn top.
      // A detected repetition loop ends the stream immediately; the error
      // is surfaced below like any other turn failure.
      if (signals.degenerated) break;
    }
  } catch (err) {
    const classified = classifyStreamCatchError({
      err,
      deps,
      steerSignal,
      tracer,
      llmSpan,
      failureKind: signals.failureKind,
    });
    signals.error = classified.error;
    signals.failureKind = classified.failureKind;
    if (classified.steeredMidStream) steeredMidStream = true;
  }

  // The provider may also have returned cleanly in response to the steer
  // abort (a well-behaved stream stops yielding instead of throwing). Catch
  // that here so the partial text is still salvaged and re-sampled.
  if (!steeredMidStream && steerSignal?.aborted && !deps.signal?.aborted) {
    steeredMidStream = true;
    signals.error = null;
  }
  // Thrown stream errors and the degeneration stop: freeze too.
  if (signals.error) toolScheduler?.freeze();
  if (!signals.error && signals.finishReasonObserved && /^content[_-]?filter$/i.test(signals.finishReason)) {
    signals.error = `provider content policy stopped the response (finish reason: ${signals.finishReason})`;
    signals.failureKind = "content_policy";
    toolScheduler?.freeze();
  }

  if (llmSpan) {
    if (signals.error) tracer.recordError(llmSpan, new Error(signals.error));
    // Record usage info gathered from the stream's usage events.
    llmSpan.attributes["gen_ai.usage.input_tokens"] = llmUsage.input;
    llmSpan.attributes["gen_ai.usage.output_tokens"] = llmUsage.output;
    llmSpan.attributes["gen_ai.usage.cache_read.input_tokens"] = llmUsage.cacheRead;
    llmSpan.attributes["gen_ai.usage.cache_write.input_tokens"] = llmUsage.cacheWrite;
    llmSpan.attributes["gen_ai.response.finish_reasons"] = [signals.finishReason];
    if (llmUsage.costUSD !== undefined) llmSpan.attributes["codepilot.usage.cost_usd"] = llmUsage.costUSD;
    if (ttftMs !== undefined) llmSpan.attributes["gen_ai.response.time_to_first_chunk"] = ttftMs / 1000;
    tracer.end(llmSpan);
  }

  const configuredProvenance = boundProviderProvenance(deps, deps.provider);
  const provenance: import("../providerCall.js").BoundProviderProvenance = signals.servedByProvider
    ? {
        model: signals.servedByModel ?? configuredProvenance.model,
        provider: signals.servedByProvider,
      }
    : { ...configuredProvenance, model: signals.servedByModel ?? configuredProvenance.model };
  await emitRequestAccounting({
    deps,
    emit,
    llmUsage,
    startedAt,
    ttftMs,
    model: provenance.model,
    servedByProvider: signals.servedByProvider,
    wireFingerprint,
    llmSpan,
    error: signals.error,
    failureKind: signals.failureKind,
    systemNoticeIds,
  });
  return {
    error: signals.error,
    failureKind: signals.failureKind,
    retryAfterMs: signals.retryAfterMs,
    callIds,
    steeredMidStream,
    finishReason: signals.finishReason,
    finishReasonObserved: signals.finishReasonObserved,
    sendMessages,
    lastInputTokens: state.lastInputTokens,
    usage: { ...llmUsage },
    provenance,
  };
}
