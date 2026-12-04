// Anthropic Messages API + SSE streaming + prompt caching (cache_control breakpoints).
// No SDK dependency — uses fetch directly.

import type { ReasoningWire } from "../config/modelReasoning.js";
import type { ReasoningEffort } from "../config/reasoningEffort.js";
import type { UsageInfo } from "../types.js";
import { parseAwsEventStream } from "./awsEventStream.js";
import { createAwsSigV4Fetch } from "./awsSigV4.js";
import { isTransientError } from "./failure.js";
import { budgetForEffort, headroomFor } from "./reasoningWire.js";
import {
  DEFAULT_FETCH_MAX_RETRIES,
  fetchWithRetry,
  parseRateLimitHeaders,
} from "./retry.js";
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, parseSse, StreamReadError, StreamStallError, StreamTruncatedError } from "./sse.js";
import { streamWithBodyRetry } from "./streamRetry.js";
import type {
  ChatProvider,
  CountTokensOptions,
  CountTokensResult,
  ProviderMessage,
  ProviderMessageContent,
  ProviderToolDef,
  StreamChatOptions,
  StreamEvent,
} from "./types.js";
import { mergeAdjacentRoles } from "./types.js";
import { isVertexAnthropicBaseURL, resolveVertexAccessToken } from "./vertexAuth.js";

export interface AnthropicProviderOptions {
  apiKey?: string;
  baseURL?: string;
  defaultModel?: string;
  smallModel?: string;
 /** Auto-attach cache_control to the last tool / system block. Default true. */
  enableCaching?: boolean;
 /** Whether the endpoint honours `cache_control` on tool definitions. The real
  * API does (default true); some gateways reject it on tools while accepting it
  * on system/message blocks. Set false to drop ONLY the tool breakpoint — system
  * and history caching stay on. No effect when caching is disabled. */
  cacheControlOnTools?: boolean;
  /** Lifetime for `cache_control` breakpoints. "5m" (default) uses the standard
   * ephemeral TTL and emits no `ttl` field. "1h" adds `ttl: "1h"` to every
   * breakpoint and sends the extended-cache-ttl beta header; endpoints that
   * don't support it ignore the field and fall back to 5m. */
  cacheTtl?: "5m" | "1h";
  headers?: Record<string, string>;
  /** Bedrock runtime: use the Messages API with SigV4 (no API key) or a
   * Bedrock API key (Bearer). */
  bedrock?: { region: string };
  /** Override the global fetch (usually a SigV4-signing wrapper). */
  fetch?: typeof fetch;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  abortOnDelayMs?: number;
  /** Idle watchdog for streaming reads: no bytes within this budget throws a
   * StreamStallError (transient — retried like a dropped connection). Default
   * 90s; set 0 to disable only when a gateway legitimately pauses longer. */
  streamIdleTimeoutMs?: number;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const API_VERSION = "2023-06-01";
const VERTEX_API_VERSION = "vertex-2023-10-16";
const BETA_PROMPT_CACHING = "prompt-caching-2024-07-31";
// Opt-in one-hour cache lifetime. Sent only when cacheTtl is "1h"; endpoints
// that do not recognise it ignore the `ttl` field and keep the 5m default.
const BETA_EXTENDED_CACHE_TTL = "extended-cache-ttl-2025-04-11";
// Lets the model think between tool calls (not just before the first
// response). Required for extended thinking to interleave with tool use.
const BETA_INTERLEAVED_THINKING = "interleaved-thinking-2025-05-14";

/**
 * Resolve the effective thinking budget from explicit budget / effort.
 * Returns 0 when thinking should stay off. The effort → budget table and the
 * per-model wire (catalog) live in `reasoningWire.ts` so Anthropic and Gemini
 * share one mapping.
 */
export function resolveThinkingBudget(
  thinkingBudget: number | undefined,
  reasoningEffort: ReasoningEffort | undefined,
  wire?: ReasoningWire,
): number {
  if (typeof thinkingBudget === "number") {
    return thinkingBudget > 0 ? Math.floor(thinkingBudget) : 0;
  }
  if (reasoningEffort) return budgetForEffort(reasoningEffort, wire);
  return 0;
}

// Anthropic requires max_tokens > thinking.budget_tokens, with the budget
// itself being at least 1024. We keep a margin so the model still has room
// to produce a visible answer / tool calls after thinking.
const MIN_THINKING_BUDGET = 1024;
const ANSWER_HEADROOM = 4096;

export class AnthropicProvider implements ChatProvider {
  readonly name = "anthropic";
  private readonly apiKey: string;
  private readonly baseURL: string;
  /** Vertex publishes Claude via the Anthropic Messages shape at a different
   * URL and with OAuth instead of x-api-key. */
  private readonly vertex: boolean;
  private readonly bedrock?: { region: string };
  private readonly fetchImpl: typeof fetch;
  readonly defaultModel: string;
  readonly smallModel: string;
  readonly maxRetries: number;
  private readonly enableCaching: boolean;
  private readonly cacheControlOnTools: boolean;
  private readonly cacheControl: { type: "ephemeral"; ttl?: "1h" };
  private readonly extendedTtl: boolean;
  private readonly extraHeaders: Record<string, string>;
  private readonly streamIdleTimeoutMs: number | undefined;
  private readonly retryOpts: {
    maxRetries: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    abortOnDelayMs?: number;
  };

  constructor(opts: AnthropicProviderOptions = {}) {
    this.baseURL = (opts.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.vertex = isVertexAnthropicBaseURL(this.baseURL);
    this.bedrock = opts.bedrock;
    // Vertex uses OAuth (explicit token or ADC); Bedrock uses SigV4 or a
    // Bedrock API key. Never reuse an Anthropic key for either.
    const key =
      opts.apiKey ??
      (this.vertex || this.bedrock ? "" : process.env.ANTHROPIC_API_KEY);
    if (!key && !this.vertex && !this.bedrock) {
      throw new Error(
        "AnthropicProvider: missing API key. Pass `apiKey` or set ANTHROPIC_API_KEY."
      );
    }
    this.apiKey = key ?? "";
    // 0 opts out (gateways with legitimate long pauses); undefined means the
    // parser runs without a watchdog.
    this.streamIdleTimeoutMs =
      opts.streamIdleTimeoutMs === 0
        ? undefined
        : (opts.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS);
    this.fetchImpl =
      opts.fetch ??
      (this.bedrock && !this.apiKey
        ? createAwsSigV4Fetch({ region: this.bedrock.region })
        : fetch);
    this.extraHeaders = { ...(opts.headers ?? {}) };
    this.defaultModel = opts.defaultModel ?? "claude-sonnet-4-5";
    this.smallModel = opts.smallModel ?? "claude-haiku-4-5";
    this.enableCaching = opts.enableCaching ?? true;
    this.cacheControlOnTools = opts.cacheControlOnTools ?? true;
    this.extendedTtl = opts.cacheTtl === "1h";
    this.cacheControl = this.extendedTtl
      ? { type: "ephemeral", ttl: "1h" }
      : { type: "ephemeral" };
    this.retryOpts = {
      maxRetries: opts.maxRetries ?? DEFAULT_FETCH_MAX_RETRIES,
      baseDelayMs: opts.baseDelayMs,
      maxDelayMs: opts.maxDelayMs,
      abortOnDelayMs: opts.abortOnDelayMs,
    };
    this.maxRetries = this.retryOpts.maxRetries;
  }

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const budget = resolveThinkingBudget(
      opts.thinkingBudget,
      opts.reasoningEffort,
      opts.reasoningWire,
    );
    const thinkingOn = budget >= MIN_THINKING_BUDGET;
    // Thinking requires max_tokens strictly greater than the budget; grow it
    // if the caller's limit (or our 4096 default) would leave no answer room.
    const baseMaxTokens = opts.maxTokens ?? 4096;
    const maxTokens = thinkingOn
      ? Math.max(baseMaxTokens, budget + headroomFor(opts.reasoningWire, ANSWER_HEADROOM))
      : baseMaxTokens;

    // Budgeted prompt-cache breakpoint placement: Anthropic allows up to 4
    // `cache_control` breakpoints. Prefer multi-block system (static policy +
    // stable env/memory) so a memory-index change does not invalidate the
    // policy prefix first (stable). Then last tool, then history — but always
    // reserve one slot for the conversation tail when messages exist, since
    // caching only system+tools would re-bill every message each turn.
    // Volatile `<runtime_context>` is peeled out of `messages` into an
    // *uncached* trailing system block — promoting it to `user` and merging
    // into the preceding tool_results user turn would rewrite that turn on
    // every subsequent request and bust the prefix (final-summary cache drop).
    const BREAKPOINT_CAP = 4;
    const systemParts = (opts.systemPromptBlocks?.filter((p) => p.trim().length > 0)
      ?? (opts.systemPrompt ? [opts.systemPrompt] : []));
    const { history: historyMessages, runtimeNotes } = peelRuntimeContextMessages(opts.messages);
    const systemCached = systemParts.length > 0 && this.enableCaching;
    const toolCached =
      !!opts.tools && opts.tools.length > 0 && this.enableCaching && this.cacheControlOnTools;
    // Reserve one breakpoint for the conversation tail: caching only system +
    // tools leaves every message uncached on each turn (peer clients always
    // keep one message-level marker). Only use the remaining slots for system,
    // keeping the full-system boundary and the earliest stable prefix.
    const historyReserve = historyMessages.length > 0 ? 1 : 0;
    const systemBudget = Math.max(
      0,
      BREAKPOINT_CAP - (toolCached ? 1 : 0) - historyReserve,
    );
    const systemBreakpoints = systemCached
      ? Math.min(systemParts.length, systemBudget)
      : 0;
    const systemMarks = new Set<number>();
    if (systemBreakpoints > 0) {
      systemMarks.add(systemParts.length - 1);
      for (let i = 0; i < systemParts.length && systemMarks.size < systemBreakpoints; i++) {
        systemMarks.add(i);
      }
    }
    const fixedBreakpoints = systemBreakpoints + (toolCached ? 1 : 0);
    const historyBudget = Math.max(0, BREAKPOINT_CAP - fixedBreakpoints);

    const anthropicMessages = mergeConsecutiveRoles(historyMessages.map(toAnthropicMessage));
    const historyBreakpoints = markConversationCache(
      anthropicMessages,
      this.enableCaching,
      this.cacheControl,
      historyBudget,
    );
    const cacheBreakpoints = fixedBreakpoints + historyBreakpoints;

    const body: Record<string, unknown> = {
      model: opts.model,
      messages: anthropicMessages,
      max_tokens: maxTokens,
      stream: true,
    };
    if (thinkingOn) {
      body.thinking = { type: "enabled", budget_tokens: budget };
    }
    const systemBlocks: Array<Record<string, unknown>> = [];
    if (systemParts.length > 0) {
      for (let i = 0; i < systemParts.length; i++) {
        const text = systemParts[i]!;
        systemBlocks.push(
          systemMarks.has(i)
            ? { type: "text", text, cache_control: this.cacheControl }
            : { type: "text", text },
        );
      }
    }
    // After the last cached system breakpoint: volatile runtime does not
    // invalidate earlier cache hits (Anthropic: content past the last
    // cache_control is outside the cached prefix).
    for (const note of runtimeNotes) {
      systemBlocks.push({ type: "text", text: note });
    }
    if (systemBlocks.length === 1 && !this.enableCaching && runtimeNotes.length === 0) {
      body.system = systemParts[0];
    } else if (systemBlocks.length > 0) {
      body.system = systemBlocks;
    }
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t, i, arr) =>
        toAnthropicTool(
          t,
          this.enableCaching && this.cacheControlOnTools && i === arr.length - 1,
          this.cacheControl,
        )
      );
      // Keep tool defs in the request (cache-prefix stable) but forbid calling
      // them when the turn budget says "answer now". Anthropic spells this
      // `tool_choice: { type: "none" }`.
      if (opts.toolChoice === "none") body.tool_choice = { type: "none" };
    }

    const modelPath = encodeURIComponent(opts.model)
      .replace(/%40/g, "@")
      .replace(/%3A/gi, ":");
    const url = this.vertex
      ? `${this.baseURL}/${modelPath}:streamRawPredict`
      : this.bedrock
        ? `${this.baseURL}/model/${modelPath}/invoke-with-response-stream`
        : `${this.baseURL}${this.baseURL.endsWith("/v1") ? "" : "/v1"}/messages`;
    if (this.vertex) {
      // Vertex takes the model in the URL and the wire version in the body.
      delete body.model;
      body.anthropic_version = VERTEX_API_VERSION;
    } else if (this.bedrock) {
      // Bedrock selects streaming via the endpoint, not a `stream` field.
      delete body.model;
      delete body.stream;
      body.anthropic_version = "bedrock-2023-05-31";
    }
    const headers: Record<string, string> = { ...this.extraHeaders };
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === "x-api-key") delete headers[k];
    }
    headers["content-type"] = "application/json";
    if (this.vertex) {
      headers["authorization"] = `Bearer ${await resolveVertexAccessToken(this.apiKey || undefined)}`;
    } else if (this.bedrock) {
      if (this.apiKey) headers["authorization"] = `Bearer ${this.apiKey}`;
    } else {
      headers["anthropic-version"] = API_VERSION;
      headers["x-api-key"] = this.apiKey;
    }
    if (this.enableCaching) {
      headers["anthropic-beta"] = BETA_PROMPT_CACHING;
      if (this.extendedTtl) {
        headers["anthropic-beta"] += `,${BETA_EXTENDED_CACHE_TTL}`;
      }
    }
    if (thinkingOn) {
      // Append so we keep prompt-caching when both are active.
      headers["anthropic-beta"] = headers["anthropic-beta"]
        ? `${headers["anthropic-beta"]},${BETA_INTERLEAVED_THINKING}`
        : BETA_INTERLEAVED_THINKING;
    }

    const doFetch = (): Promise<Response> =>
      fetchWithRetry(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: opts.signal,
      }, {
        signal: opts.signal,
        maxRetries: this.retryOpts.maxRetries,
        baseDelayMs: this.retryOpts.baseDelayMs,
        maxDelayMs: this.retryOpts.maxDelayMs,
        abortOnDelayMs: this.retryOpts.abortOnDelayMs,
        fetch: this.fetchImpl,
        onRetry: opts.onRetry
          ? (attempt, delayMs, reason, maxAttempts) =>
              opts.onRetry!({ attempt, maxAttempts, delayMs, reason })
          : undefined,
      });
    const notifyRateLimit = (res: Response): void => {
      if (!opts.onRateLimit) return;
      const rl = parseRateLimitHeaders(res);
      if (rl) opts.onRateLimit(rl);
    };
    // Body-level retry: re-issue the request when the stream dies before any
    // event was produced (header-level retries in retry.ts cannot see that).
    yield* streamWithBodyRetry(
      doFetch,
      (res) => {
        notifyRateLimit(res);
        return this.bedrock
          ? this.consumeBedrockStream(res, opts, cacheBreakpoints)
          : this.consumeMessageStream(res, opts, cacheBreakpoints);
      },
      {
        label: "Anthropic",
        isTransient: isTransientError,
        signal: opts.signal,
        onRetry: opts.onRetry
          ? (attempt, delayMs, reason, maxAttempts) =>
              opts.onRetry!({ attempt, maxAttempts, delayMs, reason })
          : undefined,
      },
    );
  }

  /** One Messages body. Stream transport failures (read errors, or an EOF
   * without `message_stop`) are rethrown for streamWithBodyRetry to retry;
   * provider-sent `error` frames still surface as error events. */
  private async *consumeMessageStream(
    res: Response,
    opts: StreamChatOptions,
    cacheBreakpoints: number,
  ): AsyncIterable<StreamEvent> {
    yield* this.consumeFrames(parseSse(res.body!, opts.signal, { idleTimeoutMs: this.streamIdleTimeoutMs }), opts, cacheBreakpoints);
  }

  /** Bedrock wraps the same Anthropic event JSON in a binary event stream. */
  private async *consumeBedrockStream(
    res: Response,
    opts: StreamChatOptions,
    cacheBreakpoints: number,
  ): AsyncIterable<StreamEvent> {
    const idleTimeoutMs = this.streamIdleTimeoutMs;
    const frames = (async function* () {
      for await (const event of parseAwsEventStream(res.body!, opts.signal, idleTimeoutMs)) {
        const type = typeof event.type === "string" ? event.type : "message";
        yield { event: type, data: JSON.stringify(event) };
      }
    })();
    yield* this.consumeFrames(frames, opts, cacheBreakpoints);
  }

  private async *consumeFrames(
    frames: AsyncIterable<{ event: string; data: string }>,
    opts: StreamChatOptions,
    cacheBreakpoints: number,
  ): AsyncIterable<StreamEvent> {
    const messageId = `msg_${Math.random().toString(36).slice(2, 10)}`;
    const accumUsage: UsageInfo = { input: 0, output: 0, cacheBreakpoints };
    let stopReason = "stop";
    const blocks = new Map<number, { type: string; id?: string; name?: string; inputJson: string; text: string; signature: string }>();

    try {
      for await (const frame of frames) {
        if (frame.event === "error") {
          let msg = frame.data;
          try {
            const j = JSON.parse(frame.data) as { error?: { message?: string } };
            if (j.error?.message) msg = j.error.message;
          } catch {
 /* keep raw */
          }
          yield { kind: "error", message: msg };
          return;
        }
        if (frame.event !== "message_start" && frame.event !== "content_block_start" && frame.event !== "content_block_delta" && frame.event !== "content_block_stop" && frame.event !== "message_delta" && frame.event !== "message_stop") {
          continue;
        }
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          continue;
        }

        switch (payload.type) {
          case "message_start": {
            const m = payload.message as { usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } } | undefined;
            if (m?.usage) {
              accumUsage.input = m.usage.input_tokens ?? accumUsage.input;
              accumUsage.cacheRead = m.usage.cache_read_input_tokens ?? 0;
              accumUsage.cacheWrite = m.usage.cache_creation_input_tokens ?? 0;
            }
            break;
          }
          case "content_block_start": {
            const idx = payload.index as number;
            const block = payload.content_block as { type: string; id?: string; name?: string; text?: string };
            blocks.set(idx, {
              type: block.type,
              id: block.id,
              name: block.name,
              inputJson: "",
              text: block.text ?? "",
              signature: "",
            });
            if (block.type === "text" && block.text) {
              yield { kind: "text_delta", messageId, text: block.text };
            }
            break;
          }
          case "content_block_delta": {
            const idx = payload.index as number;
            const delta = payload.delta as { type: string; text?: string; thinking?: string; partial_json?: string; signature?: string };
            const b = blocks.get(idx);
            if (!b) break;
            if (delta.type === "text_delta" && typeof delta.text === "string") {
              b.text += delta.text;
              yield { kind: "text_delta", messageId, text: delta.text };
            } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
              yield { kind: "thinking_delta", messageId, text: delta.thinking };
            } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
              b.signature += delta.signature;
            } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
              b.inputJson += delta.partial_json;
              const tcId = b.id ?? `toolu_${idx}`;
              yield {
                kind: "tool_input_delta",
                messageId,
                toolCallId: tcId,
                partialJson: delta.partial_json,
              };
            }
            break;
          }
          case "content_block_stop": {
            const idx = payload.index as number;
            const b = blocks.get(idx);
            if (b && b.type === "thinking") {
              // Seal the reasoning block so the agent loop persists it with
              // its signature — required to replay thinking on later turns.
              yield {
                kind: "thinking_block",
                messageId,
                ...(b.signature ? { signature: b.signature } : {}),
              };
            }
            if (b && b.type === "tool_use" && b.id && b.name) {
              let input: unknown = {};
              if (b.inputJson.length > 0) {
                try {
                  input = JSON.parse(b.inputJson);
                } catch {
                  input = { __raw: b.inputJson };
                }
              }
              yield {
                kind: "tool_call",
                messageId,
                toolCall: {
                  type: "tool_use",
                  id: b.id,
                  name: b.name,
                  input,
                },
              };
            }
            break;
          }
          case "message_delta": {
            const u = payload.usage as { output_tokens?: number } | undefined;
            if (u?.output_tokens !== undefined) {
              accumUsage.output = u.output_tokens;
            }
            const sr = (payload.delta as { stop_reason?: string } | undefined)?.stop_reason;
            if (sr) stopReason = sr;
            break;
          }
          case "message_stop": {
            yield { kind: "usage", usage: { ...accumUsage } };
            yield { kind: "done", finishReason: stopReason };
            return;
          }
        }
      }
    } catch (err) {
      // Stream transport failures must reach streamWithBodyRetry so it can
      // re-issue the request when nothing was produced yet; anything else is
      // a bug and still surfaces as an error event.
      if (err instanceof StreamReadError || err instanceof StreamTruncatedError || err instanceof StreamStallError) {
        throw err;
      }
      yield { kind: "error", message: (err as Error).message };
      return;
    }
    // The message_stop branch returns, so reaching here means the loop ended
    // without one. A caller-initiated abort is a clean stop; anything else is
    // a truncated stream.
    if (opts.signal?.aborted) {
      yield { kind: "done", finishReason: stopReason };
      return;
    }
    const truncated = new StreamTruncatedError(
      "stream ended unexpectedly: no message_stop",
    );
    yield { kind: "error", message: truncated.message };
  }

  /**
   * Exact token count via Anthropic's `/v1/messages/count_tokens` (non-
   * streaming, only on explicit demand for `/context`). Never attaches
   * cache_control and never drives compaction.
   */
  async countTokens(opts: CountTokensOptions): Promise<CountTokensResult> {
    if (this.vertex || this.bedrock) {
      throw new Error("AnthropicProvider: countTokens is not available on Vertex/Bedrock");
    }
    const body: Record<string, unknown> = {
      model: opts.model,
      messages: mergeConsecutiveRoles(opts.messages.map(toAnthropicMessage)),
    };
    if (opts.systemPrompt) body.system = opts.systemPrompt;
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }));
    }
    const url = `${this.baseURL}${this.baseURL.endsWith("/v1") ? "" : "/v1"}/messages/count_tokens`;
    const countHeaders: Record<string, string> = { ...this.extraHeaders };
    for (const k of Object.keys(countHeaders)) {
      if (k.toLowerCase() === "x-api-key") delete countHeaders[k];
    }
    countHeaders["content-type"] = "application/json";
    countHeaders["anthropic-version"] = API_VERSION;
    countHeaders["x-api-key"] = this.apiKey;
    const res = await fetchWithRetry(
      url,
      {
        method: "POST",
        headers: countHeaders,
        body: JSON.stringify(body),
        signal: opts.signal,
      },
      { signal: opts.signal },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`count_tokens ${res.status}: ${text.slice(0, 200)}`);
    }
    const json = (await res.json()) as { input_tokens?: number };
    return { inputTokens: json.input_tokens ?? 0 };
  }
}

function toAnthropicTool(
  tool: ProviderToolDef,
  attachCacheControl: boolean,
  cacheControl: { type: "ephemeral"; ttl?: "1h" },
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  };
  if (attachCacheControl) {
    out.cache_control = cacheControl;
  }
  return out;
}

/**
 * Lift harness `<runtime_context>` out of the conversation so it never becomes
 * a `user` block that `mergeConsecutiveRoles` would glue onto tool_results.
 * Returned notes ride an uncached trailing `system` text block instead.
 */
function peelRuntimeContextMessages(messages: ProviderMessage[]): {
  history: ProviderMessage[];
  runtimeNotes: string[];
} {
  const history: ProviderMessage[] = [];
  const runtimeNotes: string[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      const text = m.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      if (text.includes("<runtime_context>")) {
        runtimeNotes.push(text);
        continue;
      }
    }
    history.push(m);
  }
  return { history, runtimeNotes };
}

function contentHasRuntimeContext(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (c) =>
      c &&
      typeof c === "object" &&
      (c as { type?: string; text?: string }).type === "text" &&
      typeof (c as { text?: string }).text === "string" &&
      (c as { text: string }).text.includes("<runtime_context>"),
  );
}

export function toAnthropicMessage(m: ProviderMessage): Record<string, unknown> {
  if (m.role === "system") {
 // Anthropic takes system as a top-level field; promote text.
    const text = m.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    return { role: "user", content: [{ type: "text", text }] };
  }

  const content: unknown[] = [];
  for (const c of m.content as ProviderMessageContent[]) {
    if (c.type === "text") {
      content.push({ type: "text", text: c.text });
    } else if (c.type === "image") {
      content.push({
        type: "image",
        source: { type: "base64", media_type: c.mediaType, data: c.base64 },
      });
    } else if (c.type === "document") {
      content.push({
        type: "document",
        source: { type: "base64", media_type: c.mediaType, data: c.base64 },
      });
    } else if (c.type === "tool_use") {
      content.push({
        type: "tool_use",
        id: c.id,
        name: c.name,
        input: c.input ?? {},
      });
    } else if (c.type === "tool_result") {
      content.push({
        type: "tool_result",
        tool_use_id: c.toolCallId,
        content: c.content,
        is_error: c.isError === true,
      });
    } else if (c.type === "reasoning" && c.signature && m.role === "assistant") {
      // Extended-thinking replay: once tool results follow, Anthropic rejects
      // the turn unless the original thinking blocks come back verbatim with
      // their signature. Unsigned reasoning is never put on the wire.
      content.push({ type: "thinking", thinking: c.text, signature: c.signature });
    }
  }
  return { role: m.role, content };
}

/**
 * Place cache breakpoints on the stable conversation-history prefix (skipping
 * the volatile `<runtime_context>` + current user turn), filling whatever the
 * system + tool breakpoints left unused. Returns breakpoints placed.
 */
function markConversationCache(
  messages: Array<Record<string, unknown>>,
  enabled: boolean,
  cacheControl: { type: "ephemeral"; ttl?: "1h" },
  budget: number,
): number {
  if (!enabled || budget <= 0 || messages.length < 2) return 0;
  const isVolatile = (m: Record<string, unknown>): boolean => {
    const content = m.content as Array<{ type?: string; text?: string }> | undefined;
    return Array.isArray(content) && content.some((c) => c.type === "text" && c.text?.includes("<runtime_context>"));
  };
  const markOne = (m: Record<string, unknown>): boolean => {
    const content = m.content as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(content) || content.length === 0) return false;
    const last = content[content.length - 1]!;
    // Only text/tool_result/tool_use blocks accept cache_control.
    if (last.type === "text" || last.type === "tool_result" || last.type === "tool_use") {
      if (last.cache_control) return false; // already marked — do not double-spend
      content[content.length - 1] = { ...last, cache_control: cacheControl };
      return true;
    }
    return false;
  };
  // Walk backward from the current turn (the final message), skipping the
  // volatile tail, and mark up to `budget` stable messages.
  let placed = 0;
  let idx = messages.length - 1; // skip the current turn
  idx--;
  while (idx >= 0 && placed < budget) {
    const m = messages[idx]!;
    if (!isVolatile(m) && markOne(m)) placed += 1;
    idx--;
  }
  return placed;
}

/**
 * Anthropic requires alternating user/assistant roles. `system`-role messages
 * promoted to `user` above can place two `user`s in a row; merge adjacent
 * same-role messages by concatenating content blocks.
 *
 * Never glue a leftover `<runtime_context>` onto the preceding user turn —
 * that rewrites already-sent tool_results and busts the prompt-cache prefix
 * (OpenAI already has the same guard). Prefer `peelRuntimeContextMessages`.
 */
function mergeConsecutiveRoles(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return mergeAdjacentRoles(messages, (prev, cur) => {
    if (prev.role !== cur.role || !Array.isArray(prev.content) || !Array.isArray(cur.content)) {
      return false;
    }
    if (
      prev.role === "user" &&
      (contentHasRuntimeContext(prev.content) || contentHasRuntimeContext(cur.content))
    ) {
      return false;
    }
    prev.content = [...(prev.content as unknown[]), ...(cur.content as unknown[])];
    return true;
  });
}
