// OpenAI-compatible Chat Completions API with SSE streaming + tool_calls.
// Works with OpenAI, DeepSeek, 通义千问, vLLM, Ollama, etc. — anything that
// speaks the /v1/chat/completions streaming protocol.

import type { UsageInfo } from "../types.js";
import { isTransientError } from "./failure.js";
import { applyEffortWire, applyToggleWire } from "./reasoningWire.js";
import { fetchWithRetry, parseRateLimitHeaders } from "./retry.js";
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, parseSse, StreamReadError, StreamStallError, StreamTruncatedError } from "./sse.js";
import { streamWithBodyRetry } from "./streamRetry.js";
import type {
  ChatProvider,
  FimCompletionOptions,
  FimCompletionResult,
  ProviderMessage,
  ProviderMessageContent,
  ProviderToolDef,
  StreamChatOptions,
  StreamEvent,
} from "./types.js";
import { mergeAdjacentRoles } from "./types.js";

export interface OpenAIProviderOptions {
  apiKey?: string;
  baseURL?: string;
  defaultModel?: string;
  smallModel?: string;
  /**
   * API dialect. "openai" (default) → /v1/chat/completions (Bearer token);
   * "azure" → Azure deployment routing (`api-key` header); "responses" →
   * /v1/responses (stateful, named SSE events). All map onto the same StreamEvent.
   */
  apiStyle?: "openai" | "azure" | "responses";
  /** Azure `api-version` query param (required when apiStyle === "azure"). */
  azureApiVersion?: string;
  /** Extra HTTP headers merged into every request (auth headers still win). */
  headers?: Record<string, string>;
  /** Auth mode. "bearer" (default) sends the API key; "signed" omits auth
   * headers and expects a signing `fetch` (e.g. AWS SigV4 for Bedrock). */
  auth?: "bearer" | "signed";
  /** Override the global fetch (e.g. an AWS SigV4-signing wrapper). */
  fetch?: typeof fetch;
 /** Append `/v1` unless the baseURL already ends with it (default true; false
  * for endpoints serving the API at their root, e.g. Copilot). */
  appendV1?: boolean;
 /** Retry tuning for fetchWithRetry; generous defaults (8 retries, 2s base) so rate-limited gateways don't abort long runs. */
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
 /** Fail fast once the next retry backoff exceeds this many ms. Default 30s;
  * 0 / undefined disables. */
  abortOnDelayMs?: number;
  /** Idle watchdog: silence beyond this throws StreamStallError (transient). Default 90s; 0 disables. */
  streamIdleTimeoutMs?: number;
}

const DEFAULT_BASE_URL = "https://api.openai.com";
const DEFAULT_AZURE_API_VERSION = "2024-10-21";

export class OpenAIProvider implements ChatProvider {
  readonly name = "openai";
  private readonly apiKey: string;
  private readonly baseURL: string;
  private readonly apiStyle: "openai" | "azure" | "responses";
  private readonly azureApiVersion: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly streamIdleTimeoutMs: number | undefined;
  private readonly appendV1: boolean;
  private readonly auth: "bearer" | "signed";
  private readonly fetchImpl: typeof fetch;
  readonly defaultModel: string;
  readonly smallModel: string;
  readonly maxRetries: number;
  private readonly retryOpts: {
    maxRetries: number;
    baseDelayMs: number;
    maxDelayMs: number;
    abortOnDelayMs?: number;
  };

  constructor(opts: OpenAIProviderOptions = {}) {
    this.auth = opts.auth ?? "bearer";
    const key = opts.apiKey ?? (this.auth === "signed" ? "" : process.env.OPENAI_API_KEY);
    if (!key && this.auth !== "signed") {
      throw new Error(
        "OpenAIProvider: missing API key. Pass `apiKey` or set OPENAI_API_KEY."
      );
    }
    this.apiKey = key ?? "";
    this.fetchImpl = opts.fetch ?? fetch;
    this.apiStyle = opts.apiStyle ?? "openai";
    this.azureApiVersion = opts.azureApiVersion ?? DEFAULT_AZURE_API_VERSION;
    this.baseURL = (opts.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.extraHeaders = { ...(opts.headers ?? {}) };
    this.streamIdleTimeoutMs = opts.streamIdleTimeoutMs === 0 ? undefined : (opts.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS);
    this.appendV1 = opts.appendV1 ?? true;
    this.defaultModel = opts.defaultModel ?? "gpt-4o-mini";
    this.smallModel = opts.smallModel ?? "gpt-4o-mini";
    this.retryOpts = {
      maxRetries: opts.maxRetries ?? 8,
      baseDelayMs: opts.baseDelayMs ?? 2000,
      maxDelayMs: opts.maxDelayMs ?? 60_000,
      abortOnDelayMs: opts.abortOnDelayMs ?? 30_000,
    };
    this.maxRetries = this.retryOpts.maxRetries;
  }

  /** Request URL for the active dialect. Azure routes by deployment name
   * (the model id) and carries the api-version as a query param; "responses"
   * posts to the `/v1/responses` endpoint. */
  private requestURL(model: string): string {
    if (this.apiStyle === "azure") {
      const deployment = encodeURIComponent(model);
      return `${this.baseURL}/openai/deployments/${deployment}/chat/completions?api-version=${encodeURIComponent(this.azureApiVersion)}`;
    }
    // Tolerate baseURL with or without a trailing "/v1" (OpenAI SDK convention
    // includes it; many compatible gateways document the bare host).
    const v1 = this.versionPath();
    const path = this.apiStyle === "responses" ? "/responses" : "/chat/completions";
    return `${this.baseURL}${v1}${path}`;
  }

  /** `/v1` to insert, or "" when the endpoint already carries it or opts out. */
  private versionPath(): string {
    if (!this.appendV1) return "";
    return this.baseURL.endsWith("/v1") ? "" : "/v1";
  }

  /** Auth headers for the active dialect. Azure uses `api-key`, OpenAI uses a
   * Bearer token. */
  private authHeaders(): Record<string, string> {
    if (this.auth === "signed") return {};
    return this.apiStyle === "azure"
      ? { "api-key": this.apiKey }
      : { authorization: `Bearer ${this.apiKey}` };
  }

  /** Merge user headers under auth + content-type (auth wins on collision,
   * case-insensitive — so a custom `Authorization` cannot leave a duplicate). */
  private requestHeaders(extra?: Record<string, string>): Record<string, string> {
    const merged: Record<string, string> = {
      ...this.extraHeaders,
      "content-type": "application/json",
      ...extra,
    };
    for (const k of Object.keys(merged)) {
      const lower = k.toLowerCase();
      if (lower === "authorization" || lower === "api-key") delete merged[k];
    }
    return { ...merged, ...this.authHeaders() };
  }

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const body =
      this.apiStyle === "responses"
        ? buildResponsesBody(opts)
        : buildChatBody(opts);

 // Tolerate baseURL with or without a trailing "/v1" (OpenAI SDK convention
 // includes it; many compatible gateways document the bare host). Azure
 // routes by deployment name and api-version — see requestURL/authHeaders.
    const url = this.requestURL(opts.model);
    const doFetch = (): Promise<Response> =>
      fetchWithRetry(url, {
        method: "POST",
        headers: this.requestHeaders(),
        body: JSON.stringify(body),
        signal: opts.signal,
      }, {
        signal: opts.signal,
        maxRetries: this.retryOpts.maxRetries,
        baseDelayMs: this.retryOpts.baseDelayMs,
        maxDelayMs: this.retryOpts.maxDelayMs,
        abortOnDelayMs: this.retryOpts.abortOnDelayMs,
        fetch: this.fetchImpl,
        onRetry: (attempt, delayMs, reason, maxAttempts) => {
          if (opts.onRetry) {
            opts.onRetry({ attempt, maxAttempts, delayMs, reason });
            return;
          }
          process.stderr.write(`[retry ${attempt}/${maxAttempts}] ${reason} — waiting ${Math.round(delayMs / 1000)}s\n`);
        },
      });
    const notifyRateLimit = (res: Response): void => {
      if (!opts.onRateLimit) return;
      const rl = parseRateLimitHeaders(res);
      if (rl) opts.onRateLimit(rl);
    };
    // Body-level retry: re-issue the request when the stream dies before any
    // event was produced (header-level retries in retry.ts cannot see that).
    const retry = {
      label: "OpenAI",
      isTransient: isTransientError,
      signal: opts.signal,
      onRetry: opts.onRetry
        ? (attempt: number, delayMs: number, reason: string, maxAttempts: number) =>
            opts.onRetry!({ attempt, maxAttempts, delayMs, reason })
        : undefined,
    };
    // Both dialects stream onto the same StreamEvent union; the Responses
    // endpoint uses named SSE events, the chat endpoint streams delta chunks.
    if (this.apiStyle === "responses") {
      yield* streamWithBodyRetry(
        doFetch,
        (res) => {
          notifyRateLimit(res);
          return streamResponses(res.body!, opts.signal, this.streamIdleTimeoutMs);
        },
        retry,
      );
      return;
    }
    yield* streamWithBodyRetry(
      doFetch,
      (res) => {
        notifyRateLimit(res);
        return this.consumeChatStream(res, opts);
      },
      retry,
    );
  }

  /** One Chat Completions body. Stream transport failures (read errors, or an
   * EOF without a terminal marker) are rethrown for streamWithBodyRetry to
   * retry; provider-sent `error` frames still surface as error events. */
  private async *consumeChatStream(
    res: Response,
    opts: StreamChatOptions,
  ): AsyncIterable<StreamEvent> {

    const messageId = `chatcmpl_${Math.random().toString(36).slice(2, 10)}`;
    interface ToolAccum {
      id: string;
      name: string;
      args: string;
      emitted: boolean;
    }
    const tools = new Map<number, ToolAccum>();
    let finishReason = "stop";
    let sawDone = false;
    // `finishReason` defaults to "stop", so a value check cannot distinguish
    // "saw a terminal chunk" from "stream died before any terminal signal".
    let sawFinishReason = false;

    try {
      for await (const frame of parseSse(res.body!, opts.signal, { idleTimeoutMs: this.streamIdleTimeoutMs })) {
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
        if (frame.data === "[DONE]") {
          sawDone = true;
          break;
        }
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        const choices = payload.choices as Array<Record<string, unknown>> | undefined;
        if (Array.isArray(choices)) {
          for (const choice of choices) {
            const delta = choice.delta as Record<string, unknown> | undefined;
            if (!delta) continue;
            // Reasoning models on the OpenAI-compatible wire send thinking in a
            // separate field (`reasoning_content` or `reasoning`) alongside
            // `content`. Surface it as thinking_delta so it isn't dropped.
            const reasoning =
              (typeof delta.reasoning_content === "string" && delta.reasoning_content) ||
              (typeof delta.reasoning === "string" && delta.reasoning) ||
              "";
            if (reasoning.length > 0) {
              yield { kind: "thinking_delta", messageId, text: reasoning };
            }
            const content = delta.content;
            if (typeof content === "string" && content.length > 0) {
              yield { kind: "text_delta", messageId, text: content };
            }
            const tcDelta = delta.tool_calls as Array<Record<string, unknown>> | undefined;
            if (Array.isArray(tcDelta)) {
              for (const tc of tcDelta) {
                const idx = (tc.index as number) ?? 0;
                let acc = tools.get(idx);
                if (!acc) {
                  acc = {
                    id: (tc.id as string) ?? `call_${idx}_${Math.random().toString(36).slice(2, 8)}`,
                    name: (tc.function as { name?: string } | undefined)?.name ?? "",
                    args: "",
                    emitted: false,
                  };
                  tools.set(idx, acc);
                }
                if (typeof tc.id === "string" && tc.id.length > 0) acc.id = tc.id;
                const fn = tc.function as { name?: string; arguments?: string } | undefined;
                if (fn?.name) acc.name = fn.name;
                if (typeof fn?.arguments === "string") {
                  acc.args += fn.arguments;
                  yield {
                    kind: "tool_input_delta",
                    messageId,
                    toolCallId: acc.id,
                    partialJson: fn.arguments,
                  };
                }
              }
            }
            const fr = choice.finish_reason as string | null | undefined;
            if (fr) {
              finishReason = fr;
              sawFinishReason = true;
            }
          }
        }
        const usage = payload.usage as OpenAIUsagePayload | undefined;
        if (usage) {
          yield { kind: "usage", usage: mapOpenAIUsage(usage) };
        }
      }
      // A caller-initiated abort ends the loop without a terminal marker; that
      // is a clean stop, not a truncation.
      if (!opts.signal?.aborted && !sawDone && !sawFinishReason) {
        throw new StreamTruncatedError(
          "stream ended unexpectedly: no [DONE] and no finish_reason",
        );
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

 // Flush any fully-collected tool calls. Map preserves insertion order,
 // which matches the tool_call index order the deltas arrived in.
    for (const t of tools.values()) {
      if (t.emitted) continue;
      let input: unknown = {};
      if (t.args.length > 0) {
        try {
          input = JSON.parse(t.args);
        } catch {
          input = { __raw: t.args };
        }
      }
      yield {
        kind: "tool_call",
        messageId,
        toolCall: { type: "tool_use", id: t.id, name: t.name, input },
      };
      t.emitted = true;
    }
    yield { kind: "done", finishReason };
  }

  /**
   * Native FIM via the OpenAI-compatible `/v1/completions` endpoint with a
   * `suffix`. One non-streaming, fast-fail call (no retry — a late inline
   * completion is worse than none). OpenAI-dialect only; Azure has no equivalent.
   */
  async fim(opts: FimCompletionOptions): Promise<FimCompletionResult> {
    if (this.apiStyle === "azure") {
      throw new Error("FIM is not supported on the Azure dialect");
    }
    const url = `${this.baseURL}${this.versionPath()}/completions`;
    const body: Record<string, unknown> = {
      model: opts.model,
      prompt: opts.prefix,
      suffix: opts.suffix,
      stream: false,
    };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: this.requestHeaders(),
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`FIM ${res.status}: ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ text?: string }>;
    };
    const text = json.choices?.[0]?.text ?? "";
    return { text };
  }
}

export function buildOpenAIMessages(
  systemPrompt: string | undefined,
  messages: ProviderMessage[]
): unknown[] {
  const out: unknown[] = [];
  if (systemPrompt) out.push({ role: "system", content: systemPrompt });
    // Once the conversation has started, a later `system` message is demoted to
    // `user` (some backends like GLM-5.2 reject a non-leading system). A leading
    // system is unaffected.
  let conversationStarted = false;
  for (const m of messages) {
    if (m.role === "system") {
      const text = m.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      if (text) out.push({ role: conversationStarted ? "user" : "system", content: text });
      continue;
    }
    conversationStarted = true;
    if (m.role === "user") {
      const parts: unknown[] = [];
 // Tool results travel as `tool` messages, which must directly follow
 // the assistant turn that issued the calls — so they go out first.
      for (const c of m.content as ProviderMessageContent[]) {
        if (c.type === "tool_result") {
          out.push({
            role: "tool",
            tool_call_id: c.toolCallId,
            content: c.content === "" ? "(no output)" : c.content,
          });
        }
      }
      for (const c of m.content as ProviderMessageContent[]) {
        if (c.type === "text") {
          parts.push({ type: "text", text: c.text });
        } else if (c.type === "image") {
          parts.push({
            type: "image_url",
            image_url: { url: `data:${c.mediaType};base64,${c.base64}` },
          });
        } else if (c.type === "document") {
          // Chat-completions file input: models without document support reject
          // loudly here rather than silently missing content.
          parts.push({ type: "file", file: { filename: c.fileName ?? "document.pdf", file_data: `data:${c.mediaType};base64,${c.base64}` } });
        }
      }
      if (parts.length === 0) continue;
      if (parts.length === 1 && (parts[0] as { type: string }).type === "text") {
        out.push({ role: "user", content: (parts[0] as { text: string }).text });
      } else {
        out.push({ role: "user", content: parts });
      }
      continue;
    }
    if (m.role === "assistant") {
      const contentParts: string[] = [];
      const toolCalls: unknown[] = [];
      const toolResults: { id: string; content: string; isError?: boolean }[] = [];
      for (const c of m.content as ProviderMessageContent[]) {
        if (c.type === "text") {
          if (c.text.length > 0) contentParts.push(c.text);
        } else if (c.type === "tool_use") {
          toolCalls.push({
            id: c.id,
            type: "function",
            function: {
              name: c.name,
              arguments:
                typeof c.input === "string"
                  ? c.input
                  : JSON.stringify(c.input ?? {}),
            },
          });
        } else if (c.type === "tool_result") {
          toolResults.push({
            id: c.toolCallId,
            content: c.content,
            isError: c.isError,
          });
        }
      }
      const msg: Record<string, unknown> = { role: "assistant" };
      msg.content = contentParts.length > 0 ? contentParts.join("") : null;
      if (toolCalls.length > 0) msg.tool_calls = toolCalls;
      out.push(msg);
 // Tool results become their own `tool` messages after the assistant turn.
      for (const r of toolResults) {
        out.push({
          role: "tool",
          tool_call_id: r.id,
          content: r.content,
        });
      }
    }
  }
  return mergeConsecutiveRoles(out);
}

/** Normalize an OpenAI message's content to an array of content parts so two
 * same-role messages can be concatenated regardless of whether each carried a
 * bare string or a parts array. */
function toParts(content: unknown): unknown[] {
  if (typeof content === "string") return content === "" ? [] : [{ type: "text", text: content }];
  if (Array.isArray(content)) return content;
  return [];
}

/** True when a message's text payload contains the harness runtime wrapper. */
function contentHasRuntimeContext(content: unknown): boolean {
  if (typeof content === "string") return content.includes("<runtime_context>");
  if (!Array.isArray(content)) return false;
  return content.some(
    (p) =>
      p &&
      typeof p === "object" &&
      (p as { type?: string; text?: string }).type === "text" &&
      typeof (p as { text?: string }).text === "string" &&
      (p as { text: string }).text.includes("<runtime_context>"),
  );
}

/**
 * Collapse adjacent same-role `system`/`user` messages (from a leading
 * systemPrompt plus runtime_context, or a system demoted to `user`), merging
 * content to satisfy backends that require non-repeating roles.
 *
 * Exception: never glue a demoted `<runtime_context>` (volatile `now:`) onto
 * the preceding user turn. On a sub-agent's first request that merge baked the
 * timestamp into the task message and busted OpenAI/CCR prefix cache for every
 * later turn of the same `prompt_cache_key` (CCR showed cache_read=0 despite a
 * key). Keeping runtime as its own trailing user leaves system+tools+task stable.
 */
function mergeConsecutiveRoles(messages: unknown[]): unknown[] {
  return mergeAdjacentRoles(messages, (prevRaw, curRaw) => {
    const prev = prevRaw as { role?: string; content?: unknown };
    const cur = curRaw as { role?: string; content?: unknown };
    if (prev.role !== cur.role || (cur.role !== "system" && cur.role !== "user")) return false;
    // Keep volatile runtime as a separate trailing message for prefix cache.
    if (
      cur.role === "user" &&
      (contentHasRuntimeContext(cur.content) || contentHasRuntimeContext(prev.content))
    ) {
      return false;
    }
    if (cur.role === "system" && typeof prev.content === "string" && typeof cur.content === "string") {
      prev.content = `${prev.content}\n\n${cur.content}`;
      return true;
    }
    if (cur.role === "user") {
      prev.content = [...toParts(prev.content), ...toParts(cur.content)];
      return true;
    }
    return false;
  });
}

function toOpenAITool(tool: ProviderToolDef): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  };
}

/** Build the Chat Completions request body (the default dialect). */
function buildChatBody(opts: StreamChatOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: opts.model,
    stream: true,
    stream_options: { include_usage: true },
    messages: buildOpenAIMessages(opts.systemPrompt, opts.messages),
  };
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;
  // Stable cache-affinity key so a session's requests reuse the same cached
  // prefix (OpenAI prompt caching is prefix-automatic; this improves routing).
  if (opts.promptCacheKey) body.prompt_cache_key = opts.promptCacheKey;
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools.map(toOpenAITool);
    // Keep the tool defs in the request (cache-prefix stable) but withdraw the
    // ability to call them when the turn budget says "answer now".
    if (opts.toolChoice === "none") body.tool_choice = "none";
  }
  // Reasoning effort (o-series / reasoning models). Only sent when configured;
  // non-supporting models ignore unknown fields gracefully on most
  // OpenAI-compatible gateways, but we gate on it to avoid surprises.
  if (opts.reasoningEffort) {
    // The catalog decides the field name (and whether the model only has a
    // toggle instead of levels); without a catalog row this stays the
    // historical `reasoning_effort`.
    if (!applyEffortWire(body, opts.reasoningWire, opts.reasoningEffort)) {
      if (!applyToggleWire(body, opts.reasoningWire, true)) {
        body.reasoning_effort = opts.reasoningEffort;
      }
    }
  }
  // Provider-enforced structured output (OpenAI json_schema). The model is
  // constrained to the supplied schema. Non-supporting gateways 400 on this;
  // callers opt in explicitly via responseFormat.
  if (opts.responseFormat) {
    body.response_format = {
      type: "json_schema",
      json_schema: {
        name: opts.responseFormat.name,
        schema: opts.responseFormat.schema,
        strict: opts.responseFormat.strict ?? true,
      },
    };
  }
  return body;
}

// ---------------------------------------------------------------------------
// Responses API dialect (/v1/responses)
// ---------------------------------------------------------------------------

/** Build the Responses request body. Differs from chat in several field names:
 * the system prompt is top-level `instructions`, the conversation is an `input`
 * item array, tools are flattened, the token cap is `max_output_tokens`, and
 * reasoning is a `{ effort }` object. Maps onto the same inputs so callers are
 * dialect-agnostic. */
function buildResponsesBody(opts: StreamChatOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: opts.model,
    stream: true,
    input: buildResponsesInput(opts.messages),
  };
  if (opts.systemPrompt) body.instructions = opts.systemPrompt;
  if (opts.maxTokens) body.max_output_tokens = opts.maxTokens;
  if (opts.promptCacheKey) body.prompt_cache_key = opts.promptCacheKey;
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools.map(toResponsesTool);
    if (opts.toolChoice === "none") body.tool_choice = "none";
  }
  if (opts.reasoningEffort) {
    // Keep encrypted reasoning on the client instead of relying on stored
    // responses, so a later turn can replay the reasoning item statelessly.
    body.store = false;
    body.include = ["reasoning.encrypted_content"];
    // Request a reasoning summary so thinking is observable; raw reasoning
    // tokens are not streamed, only the summary is.
    if (!applyEffortWire(body, opts.reasoningWire, opts.reasoningEffort)) {
      body.reasoning = { effort: opts.reasoningEffort, summary: "auto" };
    }
  }
  if (opts.responseFormat) {
    body.text = {
      format: {
        type: "json_schema",
        name: opts.responseFormat.name,
        schema: opts.responseFormat.schema,
        strict: opts.responseFormat.strict ?? true,
      },
    };
  }
  return body;
}

/** Core tool → Responses function tool (flattened; no nested `function`). */
function toResponsesTool(tool: ProviderToolDef): Record<string, unknown> {
  return { type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema };
}

/** Core messages → Responses `input` item array. User/assistant text and
 * images map to input/output content parts; tool calls and their results map
 * to `function_call` / `function_call_output` items. A leading `system`
 * message (beyond the top-level `instructions`) is folded into a user item. */
export function buildResponsesInput(messages: ProviderMessage[]): unknown[] {
  const out: unknown[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      const text = msg.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      if (text) out.push({ role: "user", content: [{ type: "input_text", text }] });
      continue;
    }
    if (msg.role === "user") {
      // Tool results become standalone function_call_output items, emitted
      // before any text/image parts of the same turn.
      for (const c of msg.content) {
        if (c.type === "tool_result") {
          out.push({ type: "function_call_output", call_id: c.toolCallId, output: c.content });
        }
      }
      const parts: unknown[] = [];
      for (const c of msg.content) {
        if (c.type === "text") parts.push({ type: "input_text", text: c.text });
        else if (c.type === "image") {
          parts.push({ type: "input_image", image_url: `data:${c.mediaType};base64,${c.base64}` });
        } else if (c.type === "document") {
          parts.push({ type: "input_file", filename: c.fileName ?? "document.pdf", file_data: `data:${c.mediaType};base64,${c.base64}` });
        }
      }
      if (parts.length > 0) out.push({ role: "user", content: parts });
      continue;
    }
    // assistant
    const reasoning: unknown[] = [];
    const parts: unknown[] = [];
    const toolCalls: unknown[] = [];
    for (const c of msg.content) {
      if (c.type === "reasoning" && c.id && c.signature) {
        // OpenAI Responses reasoning item for stateless replay. `summary` is a
        // required key; empty is allowed when no summary text was streamed.
        reasoning.push({ type: "reasoning", id: c.id, summary: c.text ? [{ type: "summary_text", text: c.text }] : [], encrypted_content: c.signature });
      } else if (c.type === "text") parts.push({ type: "output_text", text: c.text });
      else if (c.type === "tool_use") {
        toolCalls.push({
          type: "function_call",
          call_id: c.id,
          name: c.name,
          arguments: JSON.stringify(c.input ?? {}),
        });
      }
    }
    out.push(...reasoning);
    if (parts.length > 0) out.push({ role: "assistant", content: parts });
    for (const tc of toolCalls) out.push(tc);
  }
  return out;
}

/** Map the Responses named-SSE stream onto the shared StreamEvent union. The
 * Responses endpoint emits `event: response.<kind>` frames (not delta chunks),
 * so this branches on `frame.event`. There is no `[DONE]` sentinel — a normal
 * stream ends on `response.completed` / `.incomplete` / `.failed`; a body that
 * closes without one of those is truncated. */
async function* streamResponses(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  streamIdleTimeoutMs?: number,
): AsyncIterable<StreamEvent> {
  const messageId = `resp_${Math.random().toString(36).slice(2, 10)}`;
  interface ToolAccum { callId: string; name: string; args: string; emitted: boolean; }
  // Keyed by the item_id the deltas carry so several concurrent calls stay
  // separate; insertion order (Map) preserves call order for the final flush.
  const tools = new Map<string, ToolAccum>();
  let finishReason = "stop";
  let sawTerminal = false;

  const flushTool = (acc: ToolAccum): StreamEvent | null => {
    if (acc.emitted) return null;
    acc.emitted = true;
    let input: unknown = {};
    if (acc.args.length > 0) {
      try { input = JSON.parse(acc.args); } catch { input = { __raw: acc.args }; }
    }
    return {
      kind: "tool_call",
      messageId,
      toolCall: { type: "tool_use", id: acc.callId, name: acc.name, input },
    };
  };

  try {
    for await (const frame of parseSse(body, signal, { idleTimeoutMs: streamIdleTimeoutMs })) {
      const event = frame.event;
      let data: Record<string, unknown> = {};
      if (frame.data && frame.data !== "[DONE]") {
        try { data = JSON.parse(frame.data) as Record<string, unknown>; } catch { continue; }
      }

      if (event === "response.output_text.delta") {
        const delta = data.delta;
        if (typeof delta === "string" && delta.length > 0) {
          yield { kind: "text_delta", messageId, text: delta };
        }
      } else if (
        event === "response.reasoning_summary_text.delta" ||
        event === "response.reasoning_text.delta"
      ) {
        const delta = data.delta;
        if (typeof delta === "string" && delta.length > 0) {
          yield { kind: "thinking_delta", messageId, text: delta };
        }
      } else if (event === "response.output_item.added") {
        const item = data.item as Record<string, unknown> | undefined;
        if (item && item.type === "function_call") {
          const itemId = (data.item_id as string) ?? (item.id as string) ?? "";
          tools.set(itemId, {
            callId: (item.call_id as string) ?? itemId,
            name: (item.name as string) ?? "",
            args: typeof item.arguments === "string" ? (item.arguments as string) : "",
            emitted: false,
          });
        }
      } else if (event === "response.function_call_arguments.delta") {
        const itemId = (data.item_id as string) ?? "";
        const delta = data.delta;
        const acc = tools.get(itemId);
        if (acc && typeof delta === "string") {
          acc.args += delta;
          yield { kind: "tool_input_delta", messageId, toolCallId: acc.callId, partialJson: delta };
        }
      } else if (event === "response.output_item.done") {
        const item = data.item as Record<string, unknown> | undefined;
        if (item && item.type === "function_call") {
          const itemId = (data.item_id as string) ?? (item.id as string) ?? "";
          let acc = tools.get(itemId);
          if (!acc) {
            acc = {
              callId: (item.call_id as string) ?? itemId,
              name: (item.name as string) ?? "",
              args: typeof item.arguments === "string" ? (item.arguments as string) : "",
              emitted: false,
            };
            tools.set(itemId, acc);
          } else if (typeof item.arguments === "string" && item.arguments.length >= acc.args.length) {
            acc.args = item.arguments;
          }
          const ev = flushTool(acc);
          if (ev) yield ev;
        } else if (item && item.type === "reasoning") {
          // Stateless replay needs both the provider item id and its encrypted
          // chain of thought; the summary text already streamed as
          // thinking_delta. Without ciphertext the block stays transcript-only.
          const id =
            typeof item.id === "string"
              ? item.id
              : typeof data.item_id === "string"
                ? data.item_id
                : "";
          const encrypted =
            typeof item.encrypted_content === "string" ? item.encrypted_content : "";
          if (id && encrypted) {
            yield { kind: "thinking_block", messageId, id, signature: encrypted };
          }
        }
      } else if (event === "response.completed" || event === "response.incomplete") {
        sawTerminal = true;
        const response = data.response as Record<string, unknown> | undefined;
        const usage = response?.usage as OpenAIUsagePayload | undefined;
        if (usage) {
          yield { kind: "usage", usage: mapOpenAIUsage(usage) };
        }
        if (event === "response.incomplete") {
          const reason = (response?.incomplete_details as { reason?: string } | undefined)?.reason;
          finishReason = reason ?? "length";
        }
      } else if (event === "response.failed" || event === "response.error" || event === "error") {
        const response = data.response as Record<string, unknown> | undefined;
        const err =
          (response?.error as { message?: string } | undefined)?.message ??
          (data.error as { message?: string } | undefined)?.message ??
          (typeof data.message === "string" ? (data.message as string) : "") ??
          frame.data;
        yield { kind: "error", message: err || "Responses stream error" };
        return;
      }
    }
    // A caller-initiated abort ends the loop without a terminal event; that
    // is a clean stop, not a truncation.
    if (!signal?.aborted && !sawTerminal) {
      throw new StreamTruncatedError(
        "stream ended unexpectedly: no response.completed/incomplete/failed",
      );
    }
  } catch (err) {
    // Stream transport failures must reach streamWithBodyRetry so it can
    // re-issue the request when nothing was produced yet.
    if (err instanceof StreamReadError || err instanceof StreamTruncatedError || err instanceof StreamStallError) {
      throw err;
    }
    yield { kind: "error", message: (err as Error).message };
    return;
  }

  // Flush any tool call that never got an explicit done event.
  for (const acc of tools.values()) {
    const ev = flushTool(acc);
    if (ev) yield ev;
  }
  yield { kind: "done", finishReason };
}

/** Chat Completions + Responses usage shapes (OpenAI, DeepSeek, gateways). */
type OpenAIUsagePayload = {
  prompt_tokens?: number;
  completion_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  prompt_cache_hit_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
  input_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
};

/** Map provider usage → {@link UsageInfo}. OpenAI itself never reports a
 * separate cache-write count (first fill is just prompt_tokens); Anthropic-
 * style gateways and a few OpenAI-compat APIs do. */
export function mapOpenAIUsage(usage: OpenAIUsagePayload): UsageInfo {
  const info: UsageInfo = {
    input: usage.prompt_tokens ?? usage.input_tokens ?? 0,
    output: usage.completion_tokens ?? usage.output_tokens ?? 0,
  };
  const cached =
    usage.prompt_tokens_details?.cached_tokens ??
    usage.input_tokens_details?.cached_tokens ??
    usage.prompt_cache_hit_tokens ??
    usage.cache_read_input_tokens ??
    usage.cached_tokens;
  if (typeof cached === "number") info.cacheRead = cached;
  const written =
    usage.prompt_tokens_details?.cache_write_tokens ??
    usage.input_tokens_details?.cache_write_tokens ??
    usage.cache_creation_input_tokens;
  if (typeof written === "number" && written > 0) info.cacheWrite = written;
  return info;
}
