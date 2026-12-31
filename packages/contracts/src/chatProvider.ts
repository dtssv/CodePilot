// ChatProvider abstraction + wire vocabulary. All providers must emit the same
// StreamEvent shape so that the agent loop can stay provider-agnostic.
// Leaf module: pure types and pure helpers — zero runtime dependencies.

import type { ContentBlock, ImageAttachment, ToolUseBlock, UsageInfo } from "./blocks.js";
import type { ReasoningWire } from "./modelReasoning.js";
import type { ProviderFailureKind } from "./provider.js";
import type { ReasoningEffort } from "./reasoningEffort.js";

export type { ProviderFailureKind } from "./provider.js";

/** How a provider replays earlier assistant reasoning on later requests.
 * Context estimates must mirror this so they neither undercount replayed
 * thinking nor bill blocks the provider will drop. */
export type ReasoningReplayPolicy =
  /** Every reasoning block with text/signature is replayed (Gemini, Chat Completions). */
  | "full"
  /** Only signed blocks replay, carrying text + signature (Anthropic). */
  | "signed"
  /** Only signed + id-bearing encrypted items replay (Responses). */
  | "encrypted"
  /** Only reasoning inside the latest user turn replays, text only (opt-in for
   * Chat gateways where replaying prior-turn reasoning is undesirable). */
  | "current-turn";

/** Description of a single tool exposed to a provider. */
export interface ProviderToolDef {
  name: string;
  description: string;
  /** Pre-serialised JSON Schema (object). */
  inputSchema: Record<string, unknown>;
}

export interface ProviderMessage {
  role: "user" | "assistant" | "system";
  content: ProviderMessageContent[];
}

export type ProviderMessageContent =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | {
      type: "tool_result";
      toolCallId: string;
      content: string;
      isError?: boolean | undefined;
      /** Tool (function) name — mirrors `ToolResultBlock.name`, which providers
       * keying responses by function name (Gemini) require. */
      name?: string | undefined;
    }
  | { type: "image"; mediaType: string; base64: string }
  // Audio attachments (e.g. MCP audio tool results). Providers translate to
  // their native audio input where supported; dialects without audio input
  // replace the block with an explicit omission text note so the model never
  // believes it heard content that was dropped.
  | { type: "audio"; mediaType: string; base64: string }
  // Non-image media (PDFs today). Providers translate to their native document
  // part; models without document support see an explicit omission note rather
  // than silence, so the model never believes it read a file it did not.
  | {
      type: "document";
      mediaType: string;
      base64: string;
      fileName?: string | undefined;
    }
  // Extended-thinking block. Signed blocks are replayed with their signature
  // (Anthropic / Responses / Gemini thoughtSignature). Unsigned text is
  // replayed on dialects that accept reasoning_content or thought parts.
  | {
      type: "reasoning";
      text: string;
      signature?: string | undefined;
      id?: string | undefined;
    };

/** Internal accumulator the agent loop consumes while a model is streaming. */
export interface AssistantAccumulator {
  messageId: string;
  text: string;
  toolCalls: ToolUseBlock[];
  usage: UsageInfo;
  /** True when the stream has completed (no further deltas). */
  done: boolean;
}

/** Deterministic input-side output-ceiling fit. This is derivation metadata
 * for diagnostics/replay, not a provider wire field: the fitted value is
 * carried in `maxTokens`, while this object explains why it changed. */
export interface InputFitResolution {
  /** Total context window used for the fit. */
  contextWindow: number;
  /** Heuristic token estimate of the complete provider input. */
  inputTokensEstimate: number;
  /** Reserved allowance for tokenizer mismatch and provider framing. */
  safetyMarginTokens: number;
  /** Output tokens left after input and safety margin, before flooring. */
  availableOutputTokens: number;
  /** Output ceiling before input fitting when one was known. */
  requestedMaxTokens?: number | undefined;
  /** Ceiling after input fitting. */
  effectiveMaxTokens: number;
  /** True when input pressure reduced the output ceiling. */
  maxTokensFittedToInput: boolean;
  reasons: string[];
}

export interface StreamChatOptions {
  model: string;
  messages: ProviderMessage[];
  tools?: ProviderToolDef[] | undefined;
  systemPrompt?: string | undefined;
  /**
   * Multi-block system prompt. When set, Anthropic sends
   * each non-empty part as its own system content block with `cache_control`,
   * so a change to the stable env/memory tier does not invalidate the static
   * policy prefix cache. Other providers join the parts with `\n\n` into
   * `systemPrompt`. Prefer this over a single concatenated string when both
   * staticPrefix and stableContext are available.
   */
  systemPromptBlocks?: string[] | undefined;
  /** Stable cache-affinity key (OpenAI `prompt_cache_key`). Routes requests
   * from the same session to the same cached prefix. Providers without an
   * explicit knob ignore it. */
  promptCacheKey?: string | undefined;
  signal?: AbortSignal | undefined;
  /** Caller-requested total output ceiling. Thinking, visible answer text,
   * and tool-call arguments all share this budget. */
  maxTokens?: number | undefined;
  /** Model/provider hard output ceiling when known. This is constraint
   * metadata for adapter-side budget resolution, not a separate wire field. */
  maxOutputTokens?: number | undefined;
  /** Input-side fit that produced `maxTokens`, when one was applied or
   * evaluated. Diagnostic metadata only; adapters must not serialize this
   * object itself into provider requests. */
  inputFit?: InputFitResolution | undefined;
  /** Per-model transient-retry budgets resolved from model capabilities.
   * Host-side control metadata: adapters use it to tune retry behavior and
   * must never serialize it into provider requests. */
  retryBudget?: import("./modelCapabilities.js").ModelRetryBudget | undefined;
  /** Model reasoning effort. Providers that support it
   * (OpenAI o-series, DeepSeek) pass this through; others ignore it. */
  reasoningEffort?: ReasoningEffort | undefined;
  /** Extended-thinking token budget (Anthropic). When > 0 the Anthropic
   * provider enables a `thinking` block with this budget and streams the
   * model's reasoning as `thinking_delta` events. Other providers ignore it.
   * Callers that only set `reasoningEffort` get a sensible budget derived
   * from it (see `anthropic.ts`); setting this explicitly takes precedence. */
  thinkingBudget?: number | undefined;
  /** How this model accepts the effort level, per the remote catalog
   * (`model-reasoning.json`). Lets a provider send `reasoning_effort`, a token
   * budget, or a plain toggle without hardcoding vendor rules. Omitted → the
   * provider's built-in default behaviour. */
  reasoningWire?: ReasoningWire | undefined;
  /**
   * Provider-enforced structured output. OpenAI dialect emits
   * `response_format: { type: "json_schema", ... }`; others ignore it.
   * Some models reject it combined with tool-calling (single-shot only).
   */
  responseFormat?:
    | {
        /** Schema name (OpenAI requires one; `[a-zA-Z0-9_-]`). */
        name: string;
        /** Pre-serialised JSON Schema object the output must conform to. */
        schema: Record<string, unknown>;
        /** Reject outputs that don't strictly match (OpenAI `strict`). Default true. */
        strict?: boolean | undefined;
      }
    | undefined;
  /** Host bookkeeping/model-assist call rather than the agent loop's next
   * model step. Replay providers use this boundary to keep transcript-derived
   * scripts aligned with loop-driving calls. */
  auxiliary?: boolean | undefined;
  /** Called before each transport-level retry (429 / 5xx / network). */
  onRetry?: ((info: { attempt: number; maxAttempts?: number | undefined; delayMs: number; reason: string }) => void) | undefined;
  /** Called with a rate-limit snapshot when a provider response carried
   * rate-limit headers. Best-effort and observational (the session surfaces the
   * latest snapshot into the status-line payload). */
  onRateLimit?:
    | ((info: { requestsRemaining?: number | undefined; tokensRemaining?: number | undefined; resetsInSeconds?: number | undefined }) => void)
    | undefined;
  /**
   * Tool-call policy: `"auto"` (default) lets the model decide; `"none"`
   * disables tool calls so the model MUST answer in text. Tool definitions
   * are still sent (keeps the prompt cache prefix stable). Omitted ⇒ auto.
   */
  toolChoice?: "auto" | "none" | undefined;
  /**
   * Recorded server-compacted replacement window (Responses dialect) from an
   * older request. Live turns never set this; reconstruction of a historical
   * request still splices the recorded items so replay matches the bytes that
   * were sent.
   */
  nativePrefix?: { coversMessages: number; items: unknown[] } | undefined;
  /** Provider-native server-side context management. Currently bound by the
   * OpenAI Responses dialect: the server compacts past the threshold and emits
   * an opaque compaction item the session adopts as the next nativePrefix. */
  contextManagement?: { type: "compaction"; compactThreshold?: number | undefined } | undefined;
}

export type StreamEvent =
  | { kind: "text_delta"; messageId: string; text: string }
  | { kind: "thinking_delta"; messageId: string; text: string }
  /** Seals the thinking block accumulated so far (text arrived via
   * `thinking_delta`) with its provider-issued signature, so the persisted
   * reasoning block can be replayed verbatim on later turns. */
  | {
      kind: "thinking_block";
      messageId: string;
      signature?: string | undefined;
      id?: string | undefined;
    }
  | {
      kind: "tool_input_delta";
      messageId: string;
      toolCallId: string;
      partialJson: string;
      /** Block name as announced when the block opened — present whenever the
       * adapter knows it, so consumers can shape previews before the seal. */
      toolName?: string | undefined;
    }
  | {
      kind: "tool_call";
      messageId: string;
      toolCall: ToolUseBlock;
    }
  | { kind: "usage"; usage: UsageInfo }
  | { kind: "done"; finishReason: string }
  | {
      kind: "error";
      message: string;
      retryAfterMs?: number | undefined;
      failureKind?: ProviderFailureKind | undefined;
    }
  /** Emitted by the fallback chain the moment it gives up on one provider and
   * re-issues the request against the next — purely observational, so a host
   * can surface which provider served the turn and why it switched. Carries the
   * from/to provider names, the triggering error message, and the structured
   * failover class. Never produced by a single provider's own stream. */
  | {
      kind: "provider_failover";
      from: string;
      to: string;
      reason: string;
      failureKind: string;
      /** Default model of the provider that took over the request. */
      model?: string | undefined;
      /** Model id on the original request, before the chain re-targeted it. */
      requestedModel?: string | undefined;
      /** Model id the backup provider actually received. */
      actualModel?: string | undefined;
    }
  /** The capability wrapper rewrote or clamped part of the outbound request
   * because the declared model capabilities disallow it (e.g. image blocks on
   * a text-only model). Emitted once per degraded stream call, before content —
   * purely observational so hosts can distinguish "user sent no image" from
   * "image was dropped by capability enforcement". */
  | {
      kind: "provider_capability_degraded";
      capability: string;
      detail: string;
      model?: string | undefined;
    }
  /** Server-side compaction item from provider-native context management.
   * `item` is the opaque provider payload adopted as the replacement window;
   * the agent loop itself treats it as observational. */
  | {
      kind: "native_compaction";
      messageId: string;
      item: Record<string, unknown>;
    };

/** Which provider generation a prepared call binds: the primary model that
 * drives the agent loop, or the small auxiliary model used for bookkeeping. */
export type ProviderCallPurpose = "primary" | "small";

/** One immutable provider-call preparation: the adapter generation plus the
 * model metadata and request defaults resolved from the same configuration
 * snapshot. Consumers must use these fields together rather than re-resolving
 * each one independently. */
export interface PreparedProviderCall {
  readonly purpose: ProviderCallPurpose;
  readonly adapter: ChatProvider;
  /** Logical configured selection (virtual selections remain virtual here). */
  readonly model: string;
  /** Physical model id placed on the wire for this preparation. */
  readonly wireModel: string;
  /** Declared context window when configuration/catalog metadata provides one. */
  readonly contextWindow?: number | undefined;
  readonly defaults: {
    readonly maxTokens?: number | undefined;
    readonly maxOutputTokens?: number | undefined;
    readonly reasoningEffort?: ReasoningEffort | undefined;
    readonly thinkingBudget?: number | undefined;
    readonly reasoningWire?: ReasoningWire | undefined;
  };
  /** Extra non-auth headers bound into the adapter at construction. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface ChatProvider {
  readonly name: string;
  readonly defaultModel: string;
  readonly smallModel: string;
  readonly maxRetries?: number | undefined;
  stream(opts: StreamChatOptions): AsyncIterable<StreamEvent>;
  /**
   * OPTIONAL native fill-in-the-middle completion. Returns middle text for a
   * prefix+suffix in one call when the provider supports a FIM endpoint.
   * Used ONLY by inline completion; callers fall back to chat otherwise.
   */
  fim?(opts: FimCompletionOptions): Promise<FimCompletionResult>;
  /**
   * OPTIONAL exact prompt token count via the provider's count-tokens API.
   * Used ONLY on explicit demand (`/context --precise`), never on a hot path
   * or to drive compaction. Providers without the API fall back to the heuristic.
   */
  countTokens?(opts: CountTokensOptions): Promise<CountTokensResult>;
  /**
   * OPTIONAL provider-native explicit compaction. Returns a replacement input
   * window for the full sent history plus how many base messages it covers.
   * Used by manual/background native compaction; providers without it keep
   * local summary compaction.
   */
  compactContext?(opts: CompactContextOptions): Promise<CompactContextResult>;
  /** JSON-serializable, secret-free description of the adapter generation and
   * construction-time wire behavior (endpoints, dialect, cache policy, retry
   * policy, wrapper/failover composition). Credentials and credential-bearing
   * header values must never appear here; header names may be listed. */
  describeConfiguration?(): Record<string, unknown>;
}

export interface CountTokensOptions {
  model: string;
  systemPrompt?: string | undefined;
  messages: ProviderMessage[];
  tools?: ProviderToolDef[] | undefined;
  signal?: AbortSignal | undefined;
}

export interface CompactContextOptions {
  model: string;
  messages: ProviderMessage[];
  systemPrompt?: string | undefined;
  systemPromptBlocks?: string[] | undefined;
  tools?: ProviderToolDef[] | undefined;
  promptCacheKey?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  reasoningWire?: ReasoningWire | undefined;
  /** Existing opaque prefix already covering the leading base messages. */
  nativePrefix?: { coversMessages: number; items: unknown[] } | undefined;
  signal?: AbortSignal | undefined;
}

export interface CompactContextResult {
  /** Wire input items that replace the covered leading messages verbatim. */
  items: unknown[];
  /** Number of trailing base messages out of `messages` replaced by `items`.
   * Defaults to `messages.length` (full replacement window). */
  coversMessages?: number | undefined;
  usage?: UsageInfo | undefined;
}

export interface CountTokensResult {
  /** Exact input (prompt) tokens the provider counts for this request. */
  inputTokens: number;
}

export interface FimCompletionOptions {
  model: string;
  /** Code before the cursor. */
  prefix: string;
  /** Code after the cursor. */
  suffix: string;
  /** Soft cap on generated tokens. */
  maxTokens?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface FimCompletionResult {
  /** The generated middle text (already stripped of any stop sequence). */
  text: string;
}

/** Build a human-readable text rendering of a ContentBlock array. */
export function renderContent(blocks: ContentBlock[]): string {
  return blocks
    .map((b) => {
      if (b.type === "text") return b.text;
      if (b.type === "tool_use") {
        return `[tool_use:${b.name}] ${JSON.stringify(b.input)}`;
      }
      if (b.type === "tool_result") {
        return `[tool_result:${b.toolCallId}${b.isError ? " error" : ""}] ${b.content}`;
      }
      return "";
    })
    .join("\n");
}

/** Build a single user-content message that may include image attachments. */
export function userMessage(text: string, images?: ImageAttachment[]): ProviderMessage {
  const content: ProviderMessageContent[] = [];
  for (const img of images ?? []) {
    content.push({
      type: "image",
      mediaType: img.mediaType,
      base64: img.base64,
    });
  }
  content.push({ type: "text", text });
  return { role: "user", content };
}

/**
 * Collapse adjacent same-role messages into one. Same-role runs are rejected
 * by strict provider backends. Each provider supplies a `mergeInto(prev, cur)`
 * callback returning `true` when it absorbed `cur`. Inputs are shallow-cloned.
 */
export function mergeAdjacentRoles<T>(messages: readonly T[], mergeInto: (prev: T, cur: T) => boolean): T[] {
  const out: T[] = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (prev !== undefined && mergeInto(prev, m)) continue;
    out.push({ ...(m as object) } as T);
  }
  return out;
}
