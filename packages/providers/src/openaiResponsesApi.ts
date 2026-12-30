// Responses API dialect: ProviderMessage[] → OpenAI /v1/responses input items
// and request-body translation, including reasoning-effort wiring.

import type { CompactContextOptions, ProviderMessage, ProviderToolDef, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { makeUnparsedInput } from "@codepilot/contracts/unparsedInput.js";
import { formatProviderError } from "./failure.js";
import type { OpenAIUsagePayload } from "./openaiUsage.js";
import { mapOpenAIUsage } from "./openaiUsage.js";
import { clampExplicitMaxTokensToHardCap } from "./outputBudget.js";
import { applyEffortWire } from "./reasoningWire.js";
import { parseSse, StreamReadError, StreamStallError, StreamTruncatedError } from "./sse.js";

/** Build the Responses request body. Differs from chat in several field names:
 * the system prompt is top-level `instructions`, the conversation is an `input`
 * item array, tools are flattened, the token cap is `max_output_tokens`, and
 * reasoning is a `{ effort }` object. Maps onto the same inputs so callers are
 * dialect-agnostic. */
export function buildResponsesBody(opts: StreamChatOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: opts.model,
    stream: true,
    input: buildResponsesInput(opts.messages, opts.nativePrefix),
  };
  if (opts.systemPrompt) body.instructions = opts.systemPrompt;
  const maxTokens = clampExplicitMaxTokensToHardCap(opts.maxTokens, opts.maxOutputTokens);
  if (maxTokens !== undefined) body.max_output_tokens = maxTokens;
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
  if (opts.contextManagement) {
    // Server-side compaction: the provider replaces the context it covers
    // with an opaque compaction item; the session adopts that item as the
    // stable native prefix for later turns.
    body.context_management = [
      {
        type: "compaction",
        ...(opts.contextManagement.compactThreshold !== undefined ? { compact_threshold: opts.contextManagement.compactThreshold } : {}),
      },
    ];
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
/** Explicit `/responses/compact` request body: the canonical input history
 * plus the same cached prefix/tools/instructions, without generation-only
 * fields. The response echoes the replacement input window. */
export function buildResponsesCompactBody(opts: CompactContextOptions): Record<string, unknown> {
  const body = buildResponsesBody({
    model: opts.model,
    messages: opts.messages,
    ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
    ...(opts.systemPromptBlocks ? { systemPromptBlocks: opts.systemPromptBlocks } : {}),
    ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
    ...(opts.promptCacheKey ? { promptCacheKey: opts.promptCacheKey } : {}),
    ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
    ...(opts.reasoningWire ? { reasoningWire: opts.reasoningWire } : {}),
    ...(opts.nativePrefix ? { nativePrefix: opts.nativePrefix } : {}),
  });
  delete body.stream;
  delete body.max_output_tokens;
  delete body.text;
  delete body.tool_choice;
  delete body.context_management;
  delete body.store;
  body.include = ["reasoning.encrypted_content"];
  return body;
}

function toResponsesTool(tool: ProviderToolDef): Record<string, unknown> {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  };
}

const responsesAudioMediaTypes = new Set(["audio/wav", "audio/mpeg", "audio/mp3", "audio/mp4", "audio/webm", "audio/ogg", "audio/pcm"]);

/** Core messages → Responses `input` item array. User/assistant text and
 * images map to input/output content parts; tool calls and their results map
 * to `function_call` / `function_call_output` items. A leading `system`
 * message (beyond the top-level `instructions`) is folded into a user item. */
export function buildResponsesInput(messages: ProviderMessage[], nativePrefix?: { coversMessages: number; items: unknown[] }): unknown[] {
  // An adopted server-compacted window replaces the covered prefix verbatim —
  // splicing anywhere else would duplicate or drop history. Coverage counts
  // in the same message space the input array is built from.
  const covered = nativePrefix ? Math.min(nativePrefix.coversMessages, messages.length) : 0;
  const out: unknown[] = nativePrefix && covered > 0 ? [...nativePrefix.items] : [];
  const rest = covered > 0 ? messages.slice(covered) : messages;
  for (const msg of rest) {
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
          out.push({
            type: "function_call_output",
            call_id: c.toolCallId,
            output: c.content,
          });
        }
      }
      const parts: unknown[] = [];
      for (const c of msg.content) {
        if (c.type === "text") parts.push({ type: "input_text", text: c.text });
        else if (c.type === "image") {
          parts.push({
            type: "input_image",
            image_url: `data:${c.mediaType};base64,${c.base64}`,
          });
        } else if (c.type === "document") {
          parts.push({
            type: "input_file",
            filename: c.fileName ?? "document.pdf",
            file_data: `data:${c.mediaType};base64,${c.base64}`,
          });
        } else if (c.type === "audio") {
          // Responses accepts inline audio via `input_audio.audio_url` for the
          // documented media types; others keep an explicit omission note.
          if (responsesAudioMediaTypes.has(c.mediaType.toLowerCase())) {
            parts.push({
              type: "input_audio",
              audio_url: `data:${c.mediaType};base64,${c.base64}`,
            });
          } else {
            parts.push({
              type: "input_text",
              text: `[audio attachment omitted: Responses input_audio does not accept ${c.mediaType}]`,
            });
          }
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
        reasoning.push({
          type: "reasoning",
          id: c.id,
          summary: c.text ? [{ type: "summary_text", text: c.text }] : [],
          encrypted_content: c.signature,
        });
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

export interface ResponsesWireEvent {
  event: string;
  data: Record<string, unknown>;
  raw?: string | undefined;
}

export interface ResponsesStreamHooks {
  onResponseId?: ((id: string) => void) | undefined;
}

/** Continuation id was rejected; the caller must resend the full request. */
export class ResponsesContinuationError extends Error {
  constructor(message = "Previous response was not found") {
    super(message);
    this.name = "ResponsesContinuationError";
  }
}

/** The websocket session expired (connection lifetime or idle close). */
export class ResponsesWsExpiredError extends Error {
  constructor(message = "Responses websocket connection expired") {
    super(message);
    this.name = "ResponsesWsExpiredError";
  }
}

function errorCode(data: Record<string, unknown>): string {
  const nested = data.error as { code?: unknown | undefined } | undefined;
  const response = data.response as { error?: { code?: unknown | undefined } | undefined } | undefined;
  const code = nested?.code ?? response?.error?.code ?? data.code;
  return typeof code === "string" ? code : "";
}

function errorMessage(data: Record<string, unknown>, fallback: string): string {
  const response = data.response as Record<string, unknown> | undefined;
  const err =
    (response?.error as { message?: string | undefined } | undefined)?.message ??
    (data.error as { message?: string | undefined } | undefined)?.message ??
    (typeof data.message === "string" ? data.message : "");
  return err || fallback;
}

function responseIdOf(data: Record<string, unknown>): string | undefined {
  const response = data.response as { id?: unknown | undefined } | undefined;
  if (typeof response?.id === "string" && response.id) return response.id;
  if (typeof data.response_id === "string" && data.response_id) return data.response_id;
  return undefined;
}

/** Map Responses named events (SSE or WebSocket JSON) onto StreamEvent. */
export async function* consumeResponsesEvents(
  events: AsyncIterable<ResponsesWireEvent>,
  signal?: AbortSignal,
  hooks?: ResponsesStreamHooks,
): AsyncIterable<StreamEvent> {
  const messageId = `resp_${Math.random().toString(36).slice(2, 10)}`;
  interface ToolAccum {
    callId: string;
    name: string;
    args: string;
    emitted: boolean;
  }
  // Keyed by the item_id the deltas carry so several concurrent calls stay
  // separate; insertion order (Map) preserves call order for the final flush.
  const tools = new Map<string, ToolAccum>();
  const seenCompactions = new Set<string>();
  let finishReason = "stop";
  let sawTerminal = false;

  const flushTool = (acc: ToolAccum): StreamEvent | null => {
    if (acc.emitted) return null;
    acc.emitted = true;
    let input: unknown = {};
    if (acc.args.length > 0) {
      try {
        input = JSON.parse(acc.args);
      } catch {
        input = makeUnparsedInput(acc.args);
      }
    }
    return {
      kind: "tool_call",
      messageId,
      toolCall: { type: "tool_use", id: acc.callId, name: acc.name, input },
    };
  };

  try {
    for await (const frame of events) {
      const event = frame.event;
      const data = frame.data;
      const id = responseIdOf(data);
      if (id) hooks?.onResponseId?.(id);

      if (event === "response.output_text.delta") {
        const delta = data.delta;
        if (typeof delta === "string" && delta.length > 0) {
          yield { kind: "text_delta", messageId, text: delta };
        }
      } else if (event === "response.reasoning_summary_text.delta" || event === "response.reasoning_text.delta") {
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
          yield {
            kind: "tool_input_delta",
            messageId,
            toolCallId: acc.callId,
            partialJson: delta,
            ...(acc.name !== "" ? { toolName: acc.name } : {}),
          };
        }
      } else if (event === "response.output_item.done") {
        const item = data.item as Record<string, unknown> | undefined;
        if (item && item.type === "compaction") {
          const key = `${typeof item.id === "string" ? item.id : ""}:${typeof item.encrypted_content === "string" ? item.encrypted_content : ""}`;
          if (!seenCompactions.has(key)) {
            seenCompactions.add(key);
            yield { kind: "native_compaction", messageId, item };
          }
        } else if (item && item.type === "function_call") {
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
          const id = typeof item.id === "string" ? item.id : typeof data.item_id === "string" ? data.item_id : "";
          const encrypted = typeof item.encrypted_content === "string" ? item.encrypted_content : "";
          if (id && encrypted) {
            yield {
              kind: "thinking_block",
              messageId,
              id,
              signature: encrypted,
            };
          }
        }
      } else if (event === "response.completed" || event === "response.incomplete") {
        sawTerminal = true;
        const response = data.response as Record<string, unknown> | undefined;
        const output = response?.output;
        if (Array.isArray(output)) {
          for (const raw of output) {
            if (!raw || typeof raw !== "object") continue;
            const item = raw as Record<string, unknown>;
            if (item.type !== "compaction") continue;
            const key = `${typeof item.id === "string" ? item.id : ""}:${typeof item.encrypted_content === "string" ? item.encrypted_content : ""}`;
            if (seenCompactions.has(key)) continue;
            seenCompactions.add(key);
            yield { kind: "native_compaction", messageId, item };
          }
        }
        const usage = response?.usage as OpenAIUsagePayload | undefined;
        if (usage) {
          yield { kind: "usage", usage: mapOpenAIUsage(usage) };
        }
        if (event === "response.incomplete") {
          const reason = (response?.incomplete_details as { reason?: string | undefined } | undefined)?.reason;
          finishReason = reason ?? "length";
        }
        // HTTP SSE ends when the body closes; a reused WebSocket stays open,
        // so a terminal event has to end consumption on both transports.
        break;
      } else if (event === "response.failed" || event === "response.error" || event === "error") {
        const code = errorCode(data);
        const err = errorMessage(data, frame.raw ?? "Responses stream error");
        if (code === "previous_response_not_found" || /previous response/i.test(err)) {
          throw new ResponsesContinuationError(err);
        }
        if (code === "websocket_connection_limit_reached" || /connection limit reached|websocket connection expired/i.test(err)) {
          throw new ResponsesWsExpiredError(err);
        }
        yield { kind: "error", message: err || "Responses stream error" };
        return;
      }
    }
    // A caller-initiated abort ends the loop without a terminal event; that
    // is a clean stop, not a truncation.
    if (!signal?.aborted && !sawTerminal) {
      throw new StreamTruncatedError("stream ended unexpectedly: no response.completed/incomplete/failed");
    }
  } catch (err) {
    // Stream transport failures must reach streamWithBodyRetry so it can
    // re-issue the request when nothing was produced yet.
    if (
      err instanceof StreamReadError ||
      err instanceof StreamTruncatedError ||
      err instanceof StreamStallError ||
      err instanceof ResponsesContinuationError ||
      err instanceof ResponsesWsExpiredError
    ) {
      throw err;
    }
    yield { kind: "error", message: formatProviderError(err) };
    return;
  }

  // Flush any tool call that never got an explicit done event.
  for (const acc of tools.values()) {
    const ev = flushTool(acc);
    if (ev) yield ev;
  }
  yield { kind: "done", finishReason };
}

/** Map the Responses named-SSE stream onto the shared StreamEvent union. The
 * Responses endpoint emits `event: response.<kind>` frames (not delta chunks),
 * so this branches on `frame.event`. There is no `[DONE]` sentinel — a normal
 * stream ends on `response.completed` / `.incomplete` / `.failed`; a body that
 * closes without one of those is truncated. */
export async function* streamResponses(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  streamIdleTimeoutMs?: number,
  hooks?: ResponsesStreamHooks,
): AsyncIterable<StreamEvent> {
  async function* sseEvents(): AsyncIterable<ResponsesWireEvent> {
    for await (const frame of parseSse(body, signal, {
      idleTimeoutMs: streamIdleTimeoutMs,
    })) {
      let data: Record<string, unknown> = {};
      if (frame.data && frame.data !== "[DONE]") {
        try {
          data = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          continue;
        }
      }
      yield { event: frame.event, data, raw: frame.data };
    }
  }
  yield* consumeResponsesEvents(sseEvents(), signal, hooks);
}
