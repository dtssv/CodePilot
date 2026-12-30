// Provider streaming: one provider turn against the wire message list.
// Volatile per-turn context rides a trailing system-role message so the
// conversation prefix stays byte-stable for implicit prompt caches.

import { splitCachedSystemPrompt } from "@codepilot/context/geometry.js";
import { capabilitiesForModel, lookupContextWindow } from "@codepilot/context/tokens.js";
import type { ChatProvider, ProviderMessage, ProviderToolDef, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { lookupModelReasoning, wireForEntry } from "@codepilot/providers/modelReasoning.js";
import { fitOutputBudgetToInput } from "./inputFit.js";
import { boundProviderCall, boundWireModel } from "./providerCall.js";

// Provider streaming
// ---------------------------------------------------------------------------

export interface WireRequestProvenance {
  /** Messages supplied by the caller before generated harness suffixes. */
  baseMessageCount: number;
  /** Exact generated suffix messages appended to the caller's messages. */
  suffixMessages: ProviderMessage[];
  hasRuntimeContext: boolean;
  hasTrailingUser: boolean;
}

/** Stream one provider turn. The session-stable context rides the cached system
 * block; the volatile per-turn context (now / plan / stall / budget) is appended
 * as its own trailing `system`-role message so the conversation prefix stays
 * byte-stable for implicit prompt caches (OpenAI / GLM). Harness nudges go at
 * the request tail, never spliced into mid-history. */
export async function* streamOnce(
  provider: ChatProvider,
  deps: AgentDeps,
  messages: ProviderMessage[],
  tools: ProviderToolDef[],
  messageId: string,
  extra: {
    /** Fresh per-turn context (live plan when one exists + progress). Replaces
     * a prompt-start `<plan>` block when present; otherwise appended. */
    liveContext?: string | undefined;
    onRetry?: StreamChatOptions["onRetry"] | undefined;
    onRateLimit?: StreamChatOptions["onRateLimit"] | undefined;
    /** Tool-call policy for this turn (see StreamChatOptions.toolChoice). */
    toolChoice?: StreamChatOptions["toolChoice"] | undefined;
    /** Per-request mid-stream steer signal (see AgentDeps.getSteerSignal). */
    steerSignal?: AbortSignal | undefined;
    /**
     * Tool-lock / wrap-up instruction. Appended as a trailing
     * `user` message AFTER `<runtime_context>` so system + tools + history keep a
     * byte-stable cached prefix; only this suffix (and `toolChoice:"none"`) change.
     * Not persisted to the event log.
     */
    trailingUser?: string | undefined;
    /** Recovery-only override: omit effort controls and force token-budgeted
     * thinking off for this one stream. Used after the model spent the whole
     * output ceiling before producing any visible answer or tool call. */
    disableReasoning?: boolean | undefined;
    /** Witness callback for the exact wire request object, invoked once per
     * stream initiation before consumption begins. A returned promise is awaited
     * before the provider stream is opened so durable request-input evidence can
     * be ordered ahead of every event caused by that request. */
    onWireRequest?: ((opts: StreamChatOptions, provenance: WireRequestProvenance) => void | Promise<void>) | undefined;
  } = {},
): AsyncIterable<StreamEvent> {
  const sys = deps.systemPrompt;
  // Cached system = static harness prefix + session-stable context
  // (lean env / git / memory index / skills). Anthropic gets them as separate
  // cache_control blocks; other providers join into one string.
  // IMPORTANT: do NOT fold `dynamicSuffix` into the system block — older
  // callers (plugin runtimes) still append per-turn notes there, and the
  // pre-split contract was `perTurn = volatileSuffix ?? dynamicSuffix`.
  const cachedSystem = splitCachedSystemPrompt(sys);
  const systemBlocks = cachedSystem.systemPromptBlocks;
  const systemBlock = cachedSystem.systemPrompt;
  // Per-turn tail = volatile context (now + plan + session notes).
  // Fall back to `dynamicSuffix` for older callers that don't set volatileSuffix
  // (and that have not already placed content in stableContext).
  let perTurn = sys?.volatileSuffix ?? (sys?.stableContext ? undefined : sys?.dynamicSuffix);
  // Not gated on sys: a session without a configured system prompt must not
  // silently drop policy notices — the merge below is sys-independent.
  if (extra.liveContext) {
    const live = extra.liveContext.trim();
    if (live.length > 0) {
      perTurn = perTurn?.includes("<plan>") ? perTurn.replace(/<plan>[\s\S]*?<\/plan>/, () => live) : `${perTurn ? `${perTurn}\n\n` : ""}${live}`;
    }
  }
  // Runtime context is harness-injected per-turn state. Append it AFTER the
  // full transcript (including any trailing assistant tool_use + tool_result
  // pair) so:
  //   1) OpenAI/GLM never see a split tool pair (invalid_argument);
  //   2) implicit prefix caches keep hitting on the whole history — only this
  //      trailing note changes between turns.
  // OpenAI keeps demoted runtime as its own trailing user (no merge into the
  // prior turn). Anthropic peels `<runtime_context>` into an uncached trailing
  // user message so `system` stays byte-stable.
  const suffixMessages: ProviderMessage[] = [];
  const dynamicSuffix = perTurn;
  if (dynamicSuffix && dynamicSuffix.trim().length > 0) {
    const note = `<runtime_context>\n${dynamicSuffix}\n</runtime_context>`;
    suffixMessages.push({
      role: "system",
      content: [{ type: "text", text: note }],
    });
  }
  // Wrap-up / tool-lock directive rides a trailing user turn — never folded
  // into runtime_context — so locking tools does not rewrite the cached
  // conversation prefix.
  const trailing = extra.trailingUser?.trim();
  if (trailing) {
    suffixMessages.push({
      role: "user",
      content: [{ type: "text", text: trailing }],
    });
  }
  const effectiveMessages = suffixMessages.length > 0 ? [...messages, ...suffixMessages] : messages;
  void messageId;
  // Either a user Stop (`deps.signal`) or a mid-stream steer (`deps.steerSignal`)
  // cuts the provider SSE. The caller distinguishes them after the stream ends:
  // a steer keeps partial text and re-samples; a Stop ends the run.
  const streamSignal = combineAbortSignals(deps.signal, extra.steerSignal);
  // Virtual selections dispatch per request: the physical model goes on the
  // wire and drives the reasoning-wire lookup, while the selection stays
  // virtual in session config. A prepared call supplies the same resolution
  // from the configuration snapshot that constructed this adapter.
  const preparedCall = boundProviderCall(deps, provider);
  const model = boundWireModel(deps, provider);
  // How this model accepts the level (plain effort field / token budget /
  // toggle) comes from the remote `model-reasoning` catalog. A model with no
  // row leaves this undefined and each adapter keeps its historical default.
  const reasoningWire = preparedCall ? preparedCall.defaults.reasoningWire : wireForEntry(lookupModelReasoning(model));
  const wireRequest: StreamChatOptions = {
    model,
    messages: effectiveMessages,
    tools,
    systemPrompt: systemBlock,
    systemPromptBlocks: systemBlocks,
    signal: streamSignal,
    maxTokens: preparedCall?.defaults.maxTokens ?? deps.config.maxTokens,
    ...(preparedCall?.defaults.maxOutputTokens !== undefined ? { maxOutputTokens: preparedCall.defaults.maxOutputTokens } : {}),
    reasoningEffort: extra.disableReasoning ? undefined : (preparedCall?.defaults.reasoningEffort ?? deps.config.reasoningEffort),
    thinkingBudget: extra.disableReasoning ? 0 : (preparedCall?.defaults.thinkingBudget ?? deps.config.thinkingBudget),
    reasoningWire,
    promptCacheKey: deps.promptCacheKey,
    responseFormat: deps.responseFormat,
    ...(deps.contextManagement ? { contextManagement: deps.contextManagement } : {}),
    ...(deps.nativePrefix ? { nativePrefix: deps.nativePrefix } : {}),
    onRetry: extra.onRetry,
    onRateLimit: extra.onRateLimit,
    toolChoice: extra.toolChoice,
  };
  // Final physical fit: input shrinking normally preserves the configured
  // output ceiling, but fixed overhead or tokenizer mismatch can still leave
  // less room than that ceiling. Only reduce a known ceiling; never invent one
  // for providers whose output default is unknown.
  const configuredCapabilities = preparedCall ? undefined : capabilitiesForModel(deps.config, model);
  const modelWindow = lookupContextWindow(model, undefined, configuredCapabilities);
  const contextWindow = deps.config.contextWindow ?? preparedCall?.contextWindow ?? modelWindow.contextWindow;
  // Native server-side compaction must see the request even when the local
  // estimate says the window is full: the provider compacts before inference.
  const inputFit = deps.nativeCompaction === true ? undefined : fitOutputBudgetToInput(wireRequest, contextWindow);
  if (inputFit) {
    if (inputFit.reasons.includes("input_exhausts_context_window")) {
      // Refuse locally: sending a 1-token ceiling can only yield an empty
      // length-truncated reply, and the truncation ladder would replay the
      // same exhausted request while re-billing the full cached prompt. The
      // context-overflow recovery path compacts/shrinks the send view once.
      throw new Error(
        `context length exhausted: estimated input ${inputFit.inputTokensEstimate} tokens plus a ` +
          `${inputFit.safetyMarginTokens}-token safety margin leaves no usable output budget ` +
          `(${inputFit.availableOutputTokens} of ${inputFit.contextWindow} tokens)`,
      );
    }
    wireRequest.inputFit = inputFit;
    if (inputFit.maxTokensFittedToInput) wireRequest.maxTokens = inputFit.effectiveMaxTokens;
  }
  // The exact object crossing the wire — fingerprinting must capture this,
  // not any upstream precursor (plugin context transforms already applied).
  await extra.onWireRequest?.(wireRequest, {
    baseMessageCount: messages.length,
    suffixMessages,
    hasRuntimeContext: suffixMessages.some((m) => m.role === "system"),
    hasTrailingUser: suffixMessages.some((m) => m.role === "user"),
  });
  yield* provider.stream(wireRequest);
}

/** Combine abort signals so the result aborts when any input aborts. Returns
 * the single defined signal when only one is present, or undefined when none
 * are. */
function combineAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  const anyFn: typeof AbortSignal.any | undefined = AbortSignal.any;
  if (typeof anyFn === "function") return anyFn(present);
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  for (const s of present) {
    if (s.aborted) {
      controller.abort();
      break;
    }
    s.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}
