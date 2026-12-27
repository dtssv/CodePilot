// Google Gemini provider — native `generateContent` streaming via fetch + SSE.
// Mapping notes: roles are "user"/"model" (no "system" — uses `systemInstruction`);
// tool calls are `functionCall` parts, results `functionResponse` on a user turn;
// `?alt=sse` frames carry `candidates[].content.parts[]` + trailing `usageMetadata`.

import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type {
  ChatProvider,
  ProviderMessage,
  ProviderMessageContent,
  ProviderToolDef,
  StreamChatOptions,
  StreamEvent,
} from "@codepilot/contracts/chatProvider.js";
import { formatProviderError, isTransientError } from "./failure.js";
import { resolveGeminiOutputBudget } from "./geminiBudget.js";
import { headerKeys } from "./providerConfigDescription.js";
import { DEFAULT_FETCH_MAX_RETRIES, fetchWithRetry, parseRateLimitHeaders } from "./retry.js";
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, parseSse, StreamReadError, StreamStallError, StreamTruncatedError } from "./sse.js";
import { retryBudgetStreamOpts, streamWithBodyRetry } from "./streamRetry.js";
import { isVertexGeminiBaseURL, resolveVertexAccessToken } from "./vertexAuth.js";

export interface GeminiProviderOptions {
  apiKey?: string | undefined;
  baseURL?: string | undefined;
  defaultModel?: string | undefined;
  smallModel?: string | undefined;
  headers?: Record<string, string> | undefined;
  maxRetries?: number | undefined;
  baseDelayMs?: number | undefined;
  maxDelayMs?: number | undefined;
  abortOnDelayMs?: number | undefined;
  /** Idle watchdog for streaming reads (see AnthropicProviderOptions). */
  streamIdleTimeoutMs?: number | undefined;
}

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export { resolveGeminiThinkingBudget } from "./geminiBudget.js";

export class GeminiProvider implements ChatProvider {
  readonly name = "gemini";
  private readonly apiKey: string;
  private readonly baseURL: string;
  private readonly vertex: boolean;
  private readonly extraHeaders: Record<string, string>;
  private readonly streamIdleTimeoutMs: number | undefined;
  readonly defaultModel: string;
  readonly smallModel: string;
  readonly maxRetries: number;
  private readonly retryOpts: {
    maxRetries: number;
    baseDelayMs?: number | undefined;
    maxDelayMs?: number | undefined;
    abortOnDelayMs?: number | undefined;
  };

  constructor(opts: GeminiProviderOptions = {}) {
    this.baseURL = (opts.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.vertex = isVertexGeminiBaseURL(this.baseURL);
    const key = opts.apiKey ?? (this.vertex ? "" : (process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY));
    if (!key && !this.vertex) {
      throw new Error("GeminiProvider: missing API key. Pass `apiKey` or set GEMINI_API_KEY / GOOGLE_API_KEY.");
    }
    this.apiKey = key ?? "";
    this.extraHeaders = { ...(opts.headers ?? {}) };
    this.streamIdleTimeoutMs = opts.streamIdleTimeoutMs === 0 ? undefined : (opts.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS);
    this.defaultModel = opts.defaultModel ?? "gemini-2.5-flash";
    this.smallModel = opts.smallModel ?? "gemini-2.5-flash";
    this.retryOpts = {
      maxRetries: opts.maxRetries ?? DEFAULT_FETCH_MAX_RETRIES,
      baseDelayMs: opts.baseDelayMs,
      maxDelayMs: opts.maxDelayMs,
      abortOnDelayMs: opts.abortOnDelayMs,
    };
    this.maxRetries = this.retryOpts.maxRetries;
  }

  describeConfiguration(): Record<string, unknown> {
    return {
      provider: "gemini",
      baseURL: this.baseURL,
      defaultModel: this.defaultModel,
      smallModel: this.smallModel,
      auth: this.vertex ? "vertex-oauth" : "api-key",
      retry: { ...this.retryOpts },
      streamIdleTimeoutMs: this.streamIdleTimeoutMs ?? 0,
      headerKeys: headerKeys(this.extraHeaders),
    };
  }

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const body: Record<string, unknown> = {
      contents: toGeminiContents(opts.messages),
    };
    if (opts.systemPrompt) {
      body.systemInstruction = { parts: [{ text: opts.systemPrompt }] };
    }
    if (opts.tools && opts.tools.length > 0) {
      body.tools = [{ functionDeclarations: opts.tools.map(toGeminiTool) }];
      // Keep the function declarations (cache-prefix stable) but forbid calling
      // them when the turn budget says "answer now". Gemini spells this
      // `toolConfig.functionCallingConfig.mode = "NONE"`.
      if (opts.toolChoice === "none") {
        body.toolConfig = { functionCallingConfig: { mode: "NONE" } };
      }
    }
    const genConfig: Record<string, unknown> = {};
    // Gemini's output cap is a shared hard cutoff for thought tokens,
    // function-call output, and visible response text. Resolve it jointly with
    // the thinking budget so reasoning cannot consume the entire capped window.
    const outputBudget = resolveGeminiOutputBudget(opts);
    if (outputBudget.maxTokens) genConfig.maxOutputTokens = outputBudget.maxTokens;
    if (outputBudget.thinkingEnabled) {
      genConfig.thinkingConfig = {
        thinkingBudget: outputBudget.thinkingBudget,
      };
    }
    if (Object.keys(genConfig).length > 0) body.generationConfig = genConfig;

    const model = (opts.model || this.defaultModel).replace(/^google\//, "");
    const url = this.vertex
      ? `${this.baseURL}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
      : `${this.baseURL}/models/${encodeURIComponent(model)}:streamGenerateContent` + `?alt=sse&key=${encodeURIComponent(this.apiKey)}`;
    const doFetch = async (): Promise<Response> => {
      const headers: Record<string, string> = {
        ...this.extraHeaders,
        "content-type": "application/json",
      };
      if (this.vertex) {
        headers.authorization = `Bearer ${await resolveVertexAccessToken(this.apiKey || undefined)}`;
      }
      return fetchWithRetry(
        url,
        {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
        {
          ...(opts.signal ? { signal: opts.signal } : {}),
          maxRetries: this.retryOpts.maxRetries,
          baseDelayMs: this.retryOpts.baseDelayMs,
          maxDelayMs: this.retryOpts.maxDelayMs,
          abortOnDelayMs: this.retryOpts.abortOnDelayMs,
          onRetry: opts.onRetry ? (attempt, delayMs, reason, maxAttempts) => opts.onRetry!({ attempt, maxAttempts, delayMs, reason }) : undefined,
        },
      );
    };
    yield* streamWithBodyRetry(
      doFetch,
      (res) => {
        if (opts.onRateLimit) {
          const rl = parseRateLimitHeaders(res);
          if (rl) opts.onRateLimit(rl);
        }
        return this.consumeStream(res.body!, opts);
      },
      {
        label: "Gemini",
        isTransient: isTransientError,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...retryBudgetStreamOpts(opts.retryBudget),
        onRetry: opts.onRetry ? (attempt, delayMs, reason, maxAttempts) => opts.onRetry!({ attempt, maxAttempts, delayMs, reason }) : undefined,
      },
    );
  }

  /** One generateContent stream. Transport failures (read errors, or an EOF
   * without any finishReason) are rethrown for streamWithBodyRetry to retry;
   * provider-sent `error` frames still surface as error events. */
  private async *consumeStream(body: ReadableStream<Uint8Array>, opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const messageId = `gmni_${Math.random().toString(36).slice(2, 10)}`;
    const usage: UsageInfo = { input: 0, output: 0 };
    let finishReason = "stop";
    let sawFinishReason = false;
    let toolIdx = 0;

    try {
      for await (const frame of parseSse(body, opts.signal, {
        idleTimeoutMs: this.streamIdleTimeoutMs,
      })) {
        if (frame.data === "[DONE]") break;
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        // Top-level error object (Gemini returns these inline on some failures).
        const err = payload.error as { message?: string | undefined } | undefined;
        if (err?.message) {
          yield { kind: "error", message: err.message };
          return;
        }
        const candidates = payload.candidates as Array<Record<string, unknown>> | undefined;
        if (Array.isArray(candidates)) {
          for (const cand of candidates) {
            const content = cand.content as { parts?: Array<Record<string, unknown>> | undefined } | undefined;
            for (const part of content?.parts ?? []) {
              const thoughtSignature = typeof part.thoughtSignature === "string" && part.thoughtSignature ? part.thoughtSignature : undefined;
              if (typeof part.text === "string" && part.text.length > 0) {
                // Gemini marks reasoning parts with `thought: true`.
                if (part.thought === true) {
                  yield { kind: "thinking_delta", messageId, text: part.text };
                } else {
                  yield { kind: "text_delta", messageId, text: part.text };
                }
              }
              if (thoughtSignature) {
                yield {
                  kind: "thinking_block",
                  messageId,
                  signature: thoughtSignature,
                };
              }
              const fc = part.functionCall as { name?: string | undefined; args?: unknown | undefined } | undefined;
              if (fc?.name) {
                const id = `call_${toolIdx++}_${Math.random().toString(36).slice(2, 8)}`;
                yield {
                  kind: "tool_call",
                  messageId,
                  toolCall: {
                    type: "tool_use",
                    id,
                    name: fc.name,
                    input: fc.args ?? {},
                  },
                };
              }
            }
            const fr = cand.finishReason as string | undefined;
            if (fr) {
              finishReason = mapFinishReason(fr);
              sawFinishReason = true;
            }
          }
        }
        const um = payload.usageMetadata as
          | {
              promptTokenCount?: number | undefined;
              candidatesTokenCount?: number | undefined;
              cachedContentTokenCount?: number | undefined;
            }
          | undefined;
        if (um) {
          // Normalization (UsageInfo invariant): Gemini's promptTokenCount is
          // INCLUSIVE of cachedContentTokenCount — subtract so input stays
          // full-price-only, and expose the raw total as promptTokens.
          const rawPrompt = um.promptTokenCount ?? usage.input;
          const cachedN = typeof um.cachedContentTokenCount === "number" ? um.cachedContentTokenCount : 0;
          usage.input = Math.max(0, rawPrompt - cachedN);
          usage.promptTokens = rawPrompt;
          usage.output = um.candidatesTokenCount ?? usage.output;
          if (typeof um.cachedContentTokenCount === "number") usage.cacheRead = um.cachedContentTokenCount;
        }
      }
      // A caller-initiated abort ends the loop without a terminal marker; that
      // is a clean stop, not a truncation. Gemini's terminal chunk is the one
      // carrying finishReason — a stream that ends without one died mid-body.
      if (!opts.signal?.aborted && !sawFinishReason) {
        throw new StreamTruncatedError("stream ended unexpectedly: no finishReason in any candidate");
      }
    } catch (e) {
      if (e instanceof StreamReadError || e instanceof StreamTruncatedError || e instanceof StreamStallError) {
        throw e;
      }
      yield { kind: "error", message: formatProviderError(e) };
      return;
    }

    yield { kind: "usage", usage: { ...usage } };
    yield { kind: "done", finishReason };
  }
}

function mapFinishReason(fr: string): string {
  switch (fr) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
      return "content_filter";
    default:
      return fr.toLowerCase();
  }
}

function toGeminiTool(tool: ProviderToolDef): Record<string, unknown> {
  // Gemini uses OpenAPI-subset schemas; strip JSON-Schema keys it rejects.
  return {
    name: tool.name,
    description: tool.description,
    parameters: sanitizeSchema(tool.inputSchema),
  };
}

/** Gemini's function schema is an OpenAPI 3 subset; drop unsupported keys
 * (`$schema`, `additionalProperties`, `$ref`, etc.) to avoid 400s. */
function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (!schema || typeof schema !== "object") return schema;
  const drop = new Set(["$schema", "additionalProperties", "$ref", "$defs", "definitions"]);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (drop.has(k)) continue;
    out[k] = sanitizeSchema(v);
  }
  return out;
}

/** Map the provider-neutral message list to Gemini `contents`. */
export function toGeminiContents(messages: ProviderMessage[]): unknown[] {
  const out: Array<{ role: "user" | "model"; parts: unknown[] }> = [];
  for (const m of messages) {
    if (m.role === "system") {
      // No system role in `contents`; fold any stray system text into a user
      // turn (the primary system prompt rides in systemInstruction).
      const text = m.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      if (text) out.push({ role: "user", parts: [{ text }] });
      continue;
    }
    const role: "user" | "model" = m.role === "assistant" ? "model" : "user";
    const parts: unknown[] = [];
    for (const c of m.content as ProviderMessageContent[]) {
      if (c.type === "reasoning") {
        if (c.text || c.signature) {
          parts.push({
            text: c.text,
            thought: true,
            ...(c.signature ? { thoughtSignature: c.signature } : {}),
          });
        }
      } else if (c.type === "text") {
        if (c.text) parts.push({ text: c.text });
      } else if (c.type === "image" || c.type === "document" || c.type === "audio") {
        parts.push({ inlineData: { mimeType: c.mediaType, data: c.base64 } });
      } else if (c.type === "tool_use") {
        parts.push({
          functionCall: { id: c.id, name: c.name, args: c.input ?? {} },
        });
      } else if (c.type === "tool_result") {
        parts.push({
          functionResponse: {
            // Gemini keys the response by function NAME (with the optional id
            // pairing it to the call) — not by toolCallId.
            id: c.toolCallId,
            name: c.name ?? c.toolCallId,
            response: { result: c.content === "" ? "(no output)" : c.content },
          },
        });
      }
    }
    if (parts.length > 0) out.push({ role, parts });
  }
  return out;
}
