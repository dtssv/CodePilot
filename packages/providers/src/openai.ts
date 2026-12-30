// OpenAI-compatible Chat Completions API with SSE streaming + tool_calls.
// Works with OpenAI, DeepSeek, 通义千问, vLLM, Ollama, etc. — anything that
// speaks the /v1/chat/completions streaming protocol.

import { makeUnparsedInput } from "@codepilot/contracts/unparsedInput.js";
import { formatProviderError, isTransientError } from "./failure.js";
import { fetchWithRetry, parseRateLimitHeaders } from "./retry.js";
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, parseSse, StreamReadError, StreamStallError, StreamTruncatedError } from "./sse.js";
import { retryBudgetStreamOpts, streamWithBodyRetry } from "./streamRetry.js";
import type {
  ChatProvider,
  CompactContextOptions,
  CompactContextResult,
  FimCompletionOptions,
  FimCompletionResult,
  StreamChatOptions,
  StreamEvent,
} from "@codepilot/contracts/chatProvider.js";
import { buildChatBody } from "./openaiChatApi.js";
import { buildResponsesBody, buildResponsesCompactBody, streamResponses } from "./openaiResponsesApi.js";
import { ResponsesWsFallbackError, ResponsesWsSession, shouldAttemptResponsesWebSocket, type ResponsesTransportStats } from "./openaiResponsesWs.js";
import { mapOpenAIUsage } from "./openaiUsage.js";
import type { OpenAIUsagePayload } from "./openaiUsage.js";
import { headerKeys } from "./providerConfigDescription.js";

export { buildOpenAIMessages } from "./openaiChatApi.js";
export { mapOpenAIUsage } from "./openaiUsage.js";
export { buildResponsesInput } from "./openaiResponsesApi.js";

export interface OpenAIProviderOptions {
  apiKey?: string | undefined;
  baseURL?: string | undefined;
  defaultModel?: string | undefined;
  smallModel?: string | undefined;
  /**
   * API dialect. "openai" (default) → /v1/chat/completions (Bearer token);
   * "azure" → Azure deployment routing (`api-key` header); "responses" →
   * /v1/responses (stateful, named SSE events). All map onto the same StreamEvent.
   */
  apiStyle?: "openai" | "azure" | "responses" | undefined;
  /** Azure `api-version` query param (required when apiStyle === "azure"). */
  azureApiVersion?: string | undefined;
  /** Extra HTTP headers merged into every request (auth headers still win). */
  headers?: Record<string, string> | undefined;
  /** Auth mode. "bearer" (default) sends the API key; "signed" omits auth
   * headers and expects a signing `fetch` (e.g. AWS SigV4 for Bedrock). */
  auth?: "bearer" | "signed" | undefined;
  /** Override the global fetch (e.g. an AWS SigV4-signing wrapper). */
  fetch?: typeof fetch | undefined;
  /** Append `/v1` unless the baseURL already ends with it (default true; false
   * for endpoints serving the API at their root, e.g. Copilot). */
  appendV1?: boolean | undefined;
  /** Retry tuning for fetchWithRetry; generous defaults (8 retries, 2s base) so rate-limited gateways don't abort long runs. */
  maxRetries?: number | undefined;
  baseDelayMs?: number | undefined;
  maxDelayMs?: number | undefined;
  /** Fail fast once the next retry backoff exceeds this many ms. Default 30s;
   * 0 / undefined disables. */
  abortOnDelayMs?: number | undefined;
  /** Idle watchdog: silence beyond this throws StreamStallError (transient). Default 90s; 0 disables. */
  streamIdleTimeoutMs?: number | undefined;
  /** Request-time credential resolution: when set, invoked once per stream
   * call and its result wins over the static `apiKey` for that call. OAuth
   * subscription tokens expire inside long sessions — a construction-time
   * snapshot means retrying with a dead token for hours. */
  resolveApiKey?: () => Promise<string | undefined>;
  /** Responses WebSocket transport. Default: try WS, fall back to HTTP.
   * `false` forces HTTP SSE. */
  responsesWebSocket?: boolean | undefined;
  /** Override the WebSocket outbound message cap (bytes). */
  responsesWsMaxMessageBytes?: number | undefined;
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
  private readonly resolveApiKey: (() => Promise<string | undefined>) | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly responsesWebSocket: boolean | undefined;
  private readonly responsesWs: ResponsesWsSession;
  lastResponsesTransport: ResponsesTransportStats | null = null;
  readonly defaultModel: string;
  readonly smallModel: string;
  readonly maxRetries: number;
  private readonly retryOpts: {
    maxRetries: number;
    baseDelayMs: number;
    maxDelayMs: number;
    abortOnDelayMs?: number | undefined;
  };

  constructor(opts: OpenAIProviderOptions = {}) {
    this.auth = opts.auth ?? "bearer";
    const key = opts.apiKey ?? (this.auth === "signed" ? "" : process.env.OPENAI_API_KEY);
    if (!key && this.auth !== "signed" && !opts.resolveApiKey) {
      throw new Error("OpenAIProvider: missing API key. Pass `apiKey` or set OPENAI_API_KEY.");
    }
    this.apiKey = key ?? "";
    this.resolveApiKey = opts.resolveApiKey;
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
    this.responsesWebSocket = opts.responsesWebSocket;
    this.responsesWs = new ResponsesWsSession(opts.responsesWsMaxMessageBytes);
  }

  describeConfiguration(): Record<string, unknown> {
    return {
      provider: "openai",
      apiStyle: this.apiStyle,
      baseURL: this.baseURL,
      defaultModel: this.defaultModel,
      smallModel: this.smallModel,
      ...(this.apiStyle === "azure" ? { azureApiVersion: this.azureApiVersion } : {}),
      auth: this.auth,
      credentialResolution: this.resolveApiKey ? "per-request" : "construction",
      appendV1: this.appendV1,
      retry: { ...this.retryOpts },
      streamIdleTimeoutMs: this.streamIdleTimeoutMs ?? 0,
      headerKeys: headerKeys(this.extraHeaders),
    };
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
  private authHeaders(key: string): Record<string, string> {
    if (this.auth === "signed") return {};
    return this.apiStyle === "azure" ? { "api-key": key } : { authorization: `Bearer ${key}` };
  }

  /** Merge user headers under auth + content-type (auth wins on collision,
   * case-insensitive — so a custom `Authorization` cannot leave a duplicate). */
  private requestHeaders(key: string, extra?: Record<string, string>): Record<string, string> {
    const merged: Record<string, string> = {
      ...this.extraHeaders,
      "content-type": "application/json",
      ...extra,
    };
    for (const k of Object.keys(merged)) {
      const lower = k.toLowerCase();
      if (lower === "authorization" || lower === "api-key") delete merged[k];
    }
    return { ...merged, ...this.authHeaders(key) };
  }

  /** The credential for one call: a resolver result wins, the static key is
   * the fallback when no resolver is wired or it has nothing fresher. */
  private async keyForCall(): Promise<string> {
    if (!this.resolveApiKey) return this.apiKey;
    const fresh = await this.resolveApiKey().catch(() => undefined);
    return fresh && fresh.length > 0 ? fresh : this.apiKey;
  }

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const body = this.apiStyle === "responses" ? buildResponsesBody(opts) : buildChatBody(opts);

    // Tolerate baseURL with or without a trailing "/v1" (OpenAI SDK convention
    // includes it; many compatible gateways document the bare host). Azure
    // routes by deployment name and api-version — see requestURL/authHeaders.
    const url = this.requestURL(opts.model);
    const key = await this.keyForCall();
    const doFetch = (): Promise<Response> =>
      fetchWithRetry(
        url,
        {
          method: "POST",
          headers: this.requestHeaders(key),
          body: JSON.stringify(body),
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
        {
          ...(opts.signal ? { signal: opts.signal } : {}),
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
        },
      );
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
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...retryBudgetStreamOpts(opts.retryBudget),
      onRetry: opts.onRetry
        ? (attempt: number, delayMs: number, reason: string, maxAttempts: number) => opts.onRetry!({ attempt, maxAttempts, delayMs, reason })
        : undefined,
    };
    // Both dialects stream onto the same StreamEvent union; the Responses
    // endpoint uses named SSE events, the chat endpoint streams delta chunks.
    if (this.apiStyle === "responses") {
      const httpStarted = Date.now();
      const httpUplink = Buffer.byteLength(JSON.stringify(body));
      const streamHttp = (): AsyncIterable<StreamEvent> =>
        streamWithBodyRetry(
          doFetch,
          (res) => {
            notifyRateLimit(res);
            return streamResponses(res.body!, opts.signal, this.streamIdleTimeoutMs);
          },
          retry,
        );
      if (shouldAttemptResponsesWebSocket(url, this.responsesWebSocket) && !this.responsesWs.disabled) {
        let produced = false;
        let firstTokenAt: number | undefined;
        const wsStarted = Date.now();
        try {
          for await (const ev of this.responsesWs.stream({
            httpUrl: url,
            headers: this.requestHeaders(key),
            body,
            ...(opts.signal ? { signal: opts.signal } : {}),
            idleMs: this.streamIdleTimeoutMs,
          })) {
            produced = true;
            if (firstTokenAt === undefined && (ev.kind === "text_delta" || ev.kind === "thinking_delta" || ev.kind === "tool_call")) {
              firstTokenAt = Date.now();
            }
            yield ev;
          }
          this.lastResponsesTransport = this.responsesWs.lastStats ?? {
            transport: "websocket",
            ttftMs: (firstTokenAt ?? Date.now()) - wsStarted,
            uplinkBytes: 0,
            continued: false,
          };
          return;
        } catch (err) {
          if (produced || !(err instanceof ResponsesWsFallbackError) || opts.signal?.aborted) {
            throw err;
          }
        }
      }
      let firstTokenAt: number | undefined;
      for await (const ev of streamHttp()) {
        if (firstTokenAt === undefined && (ev.kind === "text_delta" || ev.kind === "thinking_delta" || ev.kind === "tool_call")) {
          firstTokenAt = Date.now();
        }
        yield ev;
      }
      this.lastResponsesTransport = {
        transport: "http",
        fallbackReason: this.responsesWs.lastStats?.fallbackReason,
        ttftMs: (firstTokenAt ?? Date.now()) - httpStarted,
        uplinkBytes: httpUplink,
        continued: false,
      };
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

  /** Explicit provider-native compaction via `/responses/compact`. The endpoint
   * returns a replacement input window (retained items + opaque compaction). */
  async compactContext(opts: CompactContextOptions): Promise<CompactContextResult> {
    if (this.apiStyle !== "responses") {
      throw new Error(`provider-native compaction is not supported on the "${this.apiStyle}" wire`);
    }
    const url = `${this.baseURL}${this.versionPath()}/responses/compact`;
    const body = buildResponsesCompactBody(opts);
    const key = await this.keyForCall();
    const res = await fetchWithRetry(
      url,
      {
        method: "POST",
        headers: this.requestHeaders(key),
        body: JSON.stringify(body),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      {
        ...(opts.signal ? { signal: opts.signal } : {}),
        maxRetries: this.retryOpts.maxRetries,
        baseDelayMs: this.retryOpts.baseDelayMs,
        maxDelayMs: this.retryOpts.maxDelayMs,
        abortOnDelayMs: this.retryOpts.abortOnDelayMs,
        fetch: this.fetchImpl,
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`OpenAI ${res.status}: ${text.slice(0, 800)}`);
    }
    const payload = (await res.json().catch(() => null)) as
      | { output?: unknown; usage?: OpenAIUsagePayload }
      | null;
    if (!payload || !Array.isArray(payload.output) || payload.output.length === 0) {
      throw new Error("OpenAI compact response did not include output items");
    }
    // The endpoint may echo the instructions as a developer item; replay
    // already supplies instructions separately, so keep only conversation items.
    const items = payload.output.filter((item) => {
      if (!item || typeof item !== "object") return true;
      const record = item as Record<string, unknown>;
      return !(record.type === "message" && record.role === "developer");
    });
    if (items.length === 0) throw new Error("OpenAI compact response contained no usable items");
    return {
      items,
      coversMessages: opts.messages.length,
      ...(payload.usage ? { usage: mapOpenAIUsage(payload.usage) } : {}),
    };
  }

  /** One Chat Completions body. Stream transport failures (read errors, or an
   * EOF without a terminal marker) are rethrown for streamWithBodyRetry to
   * retry; provider-sent `error` frames still surface as error events. */
  private async *consumeChatStream(res: Response, opts: StreamChatOptions): AsyncIterable<StreamEvent> {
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
      for await (const frame of parseSse(res.body!, opts.signal, {
        idleTimeoutMs: this.streamIdleTimeoutMs,
      })) {
        if (frame.event === "error") {
          let msg = frame.data;
          try {
            const j = JSON.parse(frame.data) as {
              error?: { message?: string | undefined } | undefined;
            };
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
              (typeof delta.reasoning_content === "string" && delta.reasoning_content) || (typeof delta.reasoning === "string" && delta.reasoning) || "";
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
                    name: (tc.function as { name?: string | undefined } | undefined)?.name ?? "",
                    args: "",
                    emitted: false,
                  };
                  tools.set(idx, acc);
                }
                if (typeof tc.id === "string" && tc.id.length > 0) acc.id = tc.id;
                const fn = tc.function as
                  | {
                      name?: string | undefined;
                      arguments?: string | undefined;
                    }
                  | undefined;
                if (fn?.name) acc.name = fn.name;
                if (typeof fn?.arguments === "string") {
                  acc.args += fn.arguments;
                  yield {
                    kind: "tool_input_delta",
                    messageId,
                    toolCallId: acc.id,
                    partialJson: fn.arguments,
                    ...(acc.name !== "" ? { toolName: acc.name } : {}),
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
        throw new StreamTruncatedError("stream ended unexpectedly: no [DONE] and no finish_reason");
      }
    } catch (err) {
      // Stream transport failures must reach streamWithBodyRetry so it can
      // re-issue the request when nothing was produced yet; anything else is
      // a bug and still surfaces as an error event.
      if (err instanceof StreamReadError || err instanceof StreamTruncatedError || err instanceof StreamStallError) {
        throw err;
      }
      yield { kind: "error", message: formatProviderError(err) };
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
          input = makeUnparsedInput(t.args);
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
      headers: this.requestHeaders(await this.keyForCall()),
      body: JSON.stringify(body),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`FIM ${res.status}: ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ text?: string | undefined }> | undefined;
    };
    const text = json.choices?.[0]?.text ?? "";
    return { text };
  }
}

/** Chat Completions + Responses usage shapes (OpenAI, DeepSeek, gateways). */
