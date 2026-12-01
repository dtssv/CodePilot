// Dialect translation: three wire formats ⇄ the internal provider model.
//
// Inbound: parse a request body into `ProviderMessage[]` + `ProviderToolDef[]`.
// Outbound: turn the provider's `StreamEvent` stream into the dialect's SSE
// frames, and build non-streaming response bodies.
//
// Everything here is pure. The gateway server owns IO; this module owns shape,
// which is what makes the three dialects testable without a network.

import type {
  ProviderMessage,
  ProviderMessageContent,
  ProviderToolDef,
  ReasoningEffort,
  StreamEvent,
  UsageInfo,
} from "@codepilot/core";
import type { GatewayProtocol } from "@codepilot/core";

const REASONING_EFFORTS = new Set<string>(["minimal", "low", "medium", "high", "xhigh", "max"]);

function parseReasoningEffort(v: unknown): ReasoningEffort | undefined {
  return typeof v === "string" && REASONING_EFFORTS.has(v) ? (v as ReasoningEffort) : undefined;
}

export interface ParsedRequest {
  /** Upstream model id the client asked for (may be a route alias). */
  model: string;
  system?: string;
  systemBlocks?: string[];
  messages: ProviderMessage[];
  tools?: ProviderToolDef[];
  maxTokens?: number;
  temperature?: number;
  stream: boolean;
  /** Chat/Responses: `tool_choice`; Anthropic: `tool_choice`. Normalised to
   * the internal vocabulary the providers understand. */
  toolChoice?: "auto" | "none" | "required";
  /** Requested reasoning effort level from Chat (`reasoning_effort`) or Responses (`reasoning.effort`). */
  reasoningEffort?: ReasoningEffort;
  /** Requested extended-thinking token budget from Anthropic (`thinking.budget_tokens`). */
  thinkingBudget?: number;
}

/** A bad request body, carrying the dialect so the caller can shape the error. */
export class GatewayBadRequest extends Error {
  /** HTTP status the caller should answer with; 400 unless overridden. */
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "GatewayBadRequest";
    this.status = status;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Flatten a dialect's content field into plain text. Handles the plain string
 * form (Chat assistant/user turns) and the block-array form (Anthropic, and
 * Chat's vision turns). */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of asArray(content)) {
    if (typeof block === "string") parts.push(block);
    else if (isObject(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

/** Anthropic tool_use blocks and Chat tool_calls → internal tool_use blocks. */
function toToolUseBlocks(blocks: unknown[]): ProviderMessageContent[] {
  const out: ProviderMessageContent[] = [];
  for (const b of blocks) {
    if (!isObject(b)) continue;
    const id = str(b.id);
    if (!id) continue;
    // Anthropic: {type:"tool_use", id, name, input}
    // Chat:      {id, type:"function", function:{name, arguments:"<json>"}}
    if (b.type === "tool_use" && typeof b.name === "string") {
      out.push({ type: "tool_use", id, name: b.name, input: b.input ?? {} });
      continue;
    }
    const fn = b.function;
    if (isObject(fn) && typeof fn.name === "string") {
      out.push({ type: "tool_use", id, name: fn.name, input: parseJsonObject(fn.arguments) });
    }
  }
  return out;
}

function parseJsonObject(raw: unknown): unknown {
  if (isObject(raw)) return raw;
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

/** Anthropic Messages body. */
function parseAnthropic(body: Record<string, unknown>): ParsedRequest {
  const model = str(body.model);
  if (!model) throw new GatewayBadRequest("model is required");

  const systemBlocks: string[] = [];
  if (typeof body.system === "string") systemBlocks.push(body.system);
  else {
    for (const b of asArray(body.system)) {
      if (isObject(b) && typeof b.text === "string") systemBlocks.push(b.text);
    }
  }

  const messages: ProviderMessage[] = [];
  for (const m of asArray(body.messages)) {
    if (!isObject(m)) continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const content: ProviderMessageContent[] = [];
    if (typeof m.content === "string") {
      if (m.content) content.push({ type: "text", text: m.content });
    } else {
      for (const block of asArray(m.content)) {
        if (!isObject(block)) continue;
        if (block.type === "text" && typeof block.text === "string") {
          content.push({ type: "text", text: block.text });
        } else if (block.type === "tool_use" && str(block.id) && typeof block.name === "string") {
          content.push({ type: "tool_use", id: str(block.id)!, name: block.name, input: block.input ?? {} });
        } else if (block.type === "tool_result" && str(block.tool_use_id)) {
          content.push({
            type: "tool_result",
            toolCallId: str(block.tool_use_id)!,
            content: textOf(block.content),
            isError: block.is_error === true,
          });
        } else if (block.type === "image" && isObject(block.source)) {
          const src = block.source;
          if (src.type === "base64" && typeof src.data === "string") {
            content.push({
              type: "image",
              mediaType: str(src.media_type) ?? "image/png",
              base64: src.data,
            });
          }
        }
      }
    }
    if (content.length > 0) messages.push({ role, content });
  }

  const tools: ProviderToolDef[] = [];
  for (const t of asArray(body.tools)) {
    if (!isObject(t)) continue;
    const name = str(t.name);
    const schema = t.input_schema;
    if (!name || !isObject(schema)) continue;
    tools.push({ name, description: str(t.description) ?? "", inputSchema: schema });
  }

  const tc = body.tool_choice;
  let toolChoice: ParsedRequest["toolChoice"];
  if (isObject(tc)) toolChoice = "required";
  else if (tc === "any") toolChoice = "required";
  else if (tc === "none") toolChoice = "none";
  else if (tc === "auto") toolChoice = "auto";

  const thinkingBudget =
    isObject(body.thinking) && body.thinking.type === "enabled"
      ? num(body.thinking.budget_tokens)
      : undefined;

  return {
    model,
    system: systemBlocks.length > 0 ? systemBlocks.join("\n\n") : undefined,
    systemBlocks: systemBlocks.length > 0 ? systemBlocks : undefined,
    messages,
    tools: tools.length > 0 ? tools : undefined,
    maxTokens: num(body.max_tokens),
    temperature: num(body.temperature),
    stream: body.stream === true,
    toolChoice,
    thinkingBudget,
  };
}

/** OpenAI Chat Completions body. */
function parseOpenAIChat(body: Record<string, unknown>): ParsedRequest {
  const model = str(body.model);
  if (!model) throw new GatewayBadRequest("model is required");

  const systemBlocks: string[] = [];
  const messages: ProviderMessage[] = [];
  for (const m of asArray(body.messages)) {
    if (!isObject(m)) continue;
    const role = m.role;
    if (role === "system" || role === "developer") {
      const text = textOf(m.content);
      if (text) systemBlocks.push(text);
      continue;
    }
    const outRole = role === "assistant" ? "assistant" : role === "tool" ? "user" : "user";
    const content: ProviderMessageContent[] = [];
    if (role === "tool") {
      // A tool result is its own message in Chat; fold it into a user turn
      // carrying a tool_result block, which is the internal representation.
      const id = str(m.tool_call_id);
      if (id) {
        content.push({ type: "tool_result", toolCallId: id, content: textOf(m.content) });
      }
    } else {
      if (typeof m.content === "string") {
        if (m.content) content.push({ type: "text", text: m.content });
      } else {
        for (const block of asArray(m.content)) {
          if (!isObject(block)) continue;
          if (block.type === "text" && typeof block.text === "string") {
            content.push({ type: "text", text: block.text });
          } else if (block.type === "image_url" && isObject(block.image_url)) {
            const url = str(block.image_url.url);
            if (url?.startsWith("data:")) {
              const comma = url.indexOf(",");
              const meta = url.slice(5, comma);
              content.push({
                type: "image",
                mediaType: meta.split(";")[0] || "image/png",
                base64: url.slice(comma + 1),
              });
            }
          }
        }
      }
      for (const block of toToolUseBlocks(asArray(m.tool_calls))) content.push(block);
    }
    if (content.length > 0) messages.push({ role: outRole, content });
  }

  const tools: ProviderToolDef[] = [];
  for (const t of asArray(body.tools)) {
    if (!isObject(t)) continue;
    const fn = isObject(t.function) ? t.function : t;
    const name = str(fn.name);
    const schema = fn.parameters;
    if (!name || !isObject(schema)) continue;
    tools.push({ name, description: str(fn.description) ?? "", inputSchema: schema });
  }

  const tc = body.tool_choice;
  let toolChoice: ParsedRequest["toolChoice"];
  if (tc === "required") toolChoice = "required";
  else if (tc === "none") toolChoice = "none";
  else if (tc === "auto") toolChoice = "auto";

  return {
    model,
    system: systemBlocks.length > 0 ? systemBlocks.join("\n\n") : undefined,
    systemBlocks: systemBlocks.length > 0 ? systemBlocks : undefined,
    messages,
    tools: tools.length > 0 ? tools : undefined,
    maxTokens: num(body.max_completion_tokens) ?? num(body.max_tokens),
    temperature: num(body.temperature),
    stream: body.stream === true,
    toolChoice,
    reasoningEffort: parseReasoningEffort(body.reasoning_effort),
  };
}

/** OpenAI Responses body. `input` may be a string or an item array. */
function parseOpenAIResponses(body: Record<string, unknown>): ParsedRequest {
  const model = str(body.model);
  if (!model) throw new GatewayBadRequest("model is required");

  const systemBlocks: string[] = [];
  const instructions = str(body.instructions);
  if (instructions) systemBlocks.push(instructions);

  const messages: ProviderMessage[] = [];
  const input = body.input;
  if (typeof input === "string") {
    if (input) messages.push({ role: "user", content: [{ type: "text", text: input }] });
  } else {
    for (const item of asArray(input)) {
      if (!isObject(item)) continue;
      if (item.type === "function_call_output" && str(item.call_id)) {
        messages.push({
          role: "user",
          content: [{ type: "tool_result", toolCallId: str(item.call_id)!, content: textOf(item.output) }],
        });
        continue;
      }
      if (item.type === "function_call" && str(item.call_id) && typeof item.name === "string") {
        messages.push({
          role: "assistant",
          content: [
            { type: "tool_use", id: str(item.call_id)!, name: item.name, input: parseJsonObject(item.arguments) },
          ],
        });
        continue;
      }
      const role = item.role;
      if (role === "system" || role === "developer") {
        const text = textOf(item.content);
        if (text) systemBlocks.push(text);
        continue;
      }
      const content: ProviderMessageContent[] = [];
      if (typeof item.content === "string") {
        if (item.content) content.push({ type: "text", text: item.content });
      } else {
        for (const block of asArray(item.content)) {
          if (!isObject(block)) continue;
          if (block.type === "input_text" && typeof block.text === "string") {
            content.push({ type: "text", text: block.text });
          } else if (block.type === "output_text" && typeof block.text === "string") {
            content.push({ type: "text", text: block.text });
          } else if (block.type === "input_image" && typeof block.image_url === "string") {
            const url = block.image_url;
            if (url.startsWith("data:")) {
              const comma = url.indexOf(",");
              content.push({
                type: "image",
                mediaType: (url.slice(5, comma).split(";")[0] || "image/png"),
                base64: url.slice(comma + 1),
              });
            }
          }
        }
      }
      if (content.length > 0) {
        messages.push({ role: role === "assistant" ? "assistant" : "user", content });
      }
    }
  }

  const tools: ProviderToolDef[] = [];
  for (const t of asArray(body.tools)) {
    if (!isObject(t)) continue;
    const name = str(t.name);
    const schema = t.parameters;
    if (!name || !isObject(schema)) continue;
    tools.push({ name, description: str(t.description) ?? "", inputSchema: schema });
  }

  return {
    model,
    system: systemBlocks.length > 0 ? systemBlocks.join("\n\n") : undefined,
    systemBlocks: systemBlocks.length > 0 ? systemBlocks : undefined,
    messages,
    tools: tools.length > 0 ? tools : undefined,
    maxTokens: num(body.max_output_tokens),
    temperature: num(body.temperature),
    stream: body.stream === true,
    reasoningEffort: isObject(body.reasoning) ? parseReasoningEffort(body.reasoning.effort) : undefined,
  };
}

export function parseRequest(dialect: GatewayProtocol, body: unknown): ParsedRequest {
  if (!isObject(body)) throw new GatewayBadRequest("request body must be a JSON object");
  if (dialect === "anthropic") return parseAnthropic(body);
  if (dialect === "openai-responses") return parseOpenAIResponses(body);
  return parseOpenAIChat(body);
}

// ---------------------------------------------------------------------------
// Outbound: SSE frames
// ---------------------------------------------------------------------------

export interface SseFrame {
  /** `event:` name; omitted for Chat, which uses bare `data:` frames. */
  event?: string;
  data: string;
}

/** Stateful per-request serializer: the dialects need ids and running counters
 * that only make sense across a whole stream. */
export interface StreamSerializer {
  /** Frames to emit before any provider event (e.g. Anthropic's message_start). */
  start(model: string): SseFrame[];
  /** Translate one provider event into frames. */
  push(ev: StreamEvent): SseFrame[];
  /** Frames to close the stream (usage, finish reason, terminator). */
  finish(finishReason: string, usage: UsageInfo | undefined): SseFrame[];
}

function sse(event: string | undefined, obj: unknown): SseFrame {
  return event ? { event, data: JSON.stringify(obj) } : { data: JSON.stringify(obj) };
}

function chatChunk(id: string, model: string, delta: Record<string, unknown>, finish?: string): SseFrame {
  return sse(undefined, {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  });
}

/** OpenAI Chat Completions: bare `data:` frames, terminated by `[DONE]`. */
function chatSerializer(): StreamSerializer {
  const id = `chatcmpl-${Math.random().toString(36).slice(2, 12)}`;
  let model = "";
  let toolIndex = 0;
  const seenTools = new Set<string>();
  return {
    start(m) {
      model = m;
      return [chatChunk(id, model, { role: "assistant", content: "" })];
    },
    push(ev) {
      if (ev.kind === "thinking_delta") return [chatChunk(id, model, { reasoning_content: ev.text })];
      if (ev.kind === "text_delta") return [chatChunk(id, model, { content: ev.text })];
      if (ev.kind === "tool_input_delta") {
        // Chat streams tool arguments as deltas against a tool_call index.
        if (!seenTools.has(ev.toolCallId)) {
          seenTools.add(ev.toolCallId);
          toolIndex = seenTools.size - 1;
          return [
            chatChunk(id, model, {
              tool_calls: [
                {
                  index: toolIndex,
                  id: ev.toolCallId,
                  type: "function",
                  function: { name: "", arguments: ev.partialJson },
                },
              ],
            }),
          ];
        }
        return [
          chatChunk(id, model, {
            tool_calls: [{ index: toolIndex, function: { arguments: ev.partialJson } }],
          }),
        ];
      }
      if (ev.kind === "tool_call") {
        return [
          chatChunk(id, model, {
            tool_calls: [
              {
                index: toolIndex,
                id: ev.toolCall.id,
                type: "function",
                function: { name: ev.toolCall.name, arguments: JSON.stringify(ev.toolCall.input ?? {}) },
              },
            ],
          }),
        ];
      }
      if (ev.kind === "error") {
        return [sse(undefined, { error: { message: ev.message, type: "upstream_error" } })];
      }
      return [];
    },
    finish(reason, usage) {
      const frames = [chatChunk(id, model, {}, mapFinishChat(reason))];
      if (usage) {
        frames.push(
          sse(undefined, {
            id,
            object: "chat.completion.chunk",
            model,
            choices: [],
            usage: {
              prompt_tokens: usage.input + (usage.cacheRead ?? 0),
              completion_tokens: usage.output,
              total_tokens: usage.input + (usage.cacheRead ?? 0) + usage.output,
              prompt_tokens_details: { cached_tokens: usage.cacheRead ?? 0 },
            },
          }),
        );
      }
      frames.push({ data: "[DONE]" });
      return frames;
    },
  };
}

function mapFinishChat(reason: string): string {
  if (reason === "tool_use" || reason === "tool_calls") return "tool_calls";
  if (reason === "max_tokens" || reason === "length") return "length";
  if (reason === "stop" || reason === "end_turn" || reason === "stop_sequence") return "stop";
  return "stop";
}

/** Anthropic Messages: named `event:` frames around a message envelope. */
function anthropicSerializer(): StreamSerializer {
  const id = `msg_${Math.random().toString(36).slice(2, 14)}`;
  let model = "";
  let index = 0;
  let openBlock: "thinking" | "text" | "tool_use" | undefined;
  const toolBlocks = new Map<string, number>();
  let finalUsage: UsageInfo | undefined;
  return {
    start(m) {
      model = m;
      return [
        sse("message_start", {
          type: "message_start",
          message: {
            id,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        }),
      ];
    },
    push(ev) {
      const out: SseFrame[] = [];
      if (ev.kind === "thinking_delta") {
        if (openBlock !== "thinking") {
          if (openBlock === "text") {
            out.push(sse("content_block_stop", { type: "content_block_stop", index }));
            index += 1;
          }
          openBlock = "thinking";
          out.push(
            sse("content_block_start", {
              type: "content_block_start",
              index,
              content_block: { type: "thinking", thinking: "" },
            }),
          );
        }
        out.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "thinking_delta", thinking: ev.text },
          }),
        );
        return out;
      }
      if (ev.kind === "text_delta") {
        if (openBlock !== "text") {
          if (openBlock === "thinking") {
            out.push(sse("content_block_stop", { type: "content_block_stop", index }));
            index += 1;
          }
          openBlock = "text";
          out.push(
            sse("content_block_start", {
              type: "content_block_start",
              index,
              content_block: { type: "text", text: "" },
            }),
          );
        }
        out.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "text_delta", text: ev.text },
          }),
        );
        return out;
      }
      if (ev.kind === "tool_input_delta") {
        if (!toolBlocks.has(ev.toolCallId)) {
          if (openBlock === "text" || openBlock === "thinking") {
            out.push(sse("content_block_stop", { type: "content_block_stop", index }));
            index += 1;
          }
          openBlock = "tool_use";
          toolBlocks.set(ev.toolCallId, index);
          out.push(
            sse("content_block_start", {
              type: "content_block_start",
              index,
              content_block: { type: "tool_use", id: ev.toolCallId, name: "", input: {} },
            }),
          );
          index += 1;
        }
        out.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index: toolBlocks.get(ev.toolCallId)!,
            delta: { type: "input_json_delta", partial_json: ev.partialJson },
          }),
        );
        return out;
      }
      if (ev.kind === "tool_call") {
        if (!toolBlocks.has(ev.toolCall.id) && (openBlock === "text" || openBlock === "thinking")) {
          out.push(sse("content_block_stop", { type: "content_block_stop", index }));
          index += 1;
          openBlock = "tool_use";
        }
        const bi = toolBlocks.get(ev.toolCall.id) ?? index;
        if (!toolBlocks.has(ev.toolCall.id)) {
          toolBlocks.set(ev.toolCall.id, bi);
          out.push(
            sse("content_block_start", {
              type: "content_block_start",
              index: bi,
              content_block: { type: "tool_use", id: ev.toolCall.id, name: ev.toolCall.name, input: {} },
            }),
          );
          index = bi + 1;
        }
        out.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index: bi,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(ev.toolCall.input ?? {}) },
          }),
        );
        return out;
      }
      if (ev.kind === "usage") {
        finalUsage = ev.usage;
        return out;
      }
      if (ev.kind === "error") {
        return [
          sse("error", {
            type: "error",
            error: { type: "api_error", message: ev.message },
          }),
        ];
      }
      return out;
    },
    finish(reason, usage) {
      const u = usage ?? finalUsage;
      const frames: SseFrame[] = [];
      if (openBlock !== undefined) {
        const closeIndex = openBlock === "tool_use" ? Math.max(0, index - 1) : index;
        frames.push(sse("content_block_stop", { type: "content_block_stop", index: closeIndex }));
      }
      frames.push(
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: mapFinishAnthropic(reason) },
          usage: { output_tokens: u?.output ?? 0 },
        }),
      );
      frames.push(sse("message_stop", { type: "message_stop" }));
      return frames;
    },
    // Anthropic reports input tokens on message_start in the real API; we only
    // learn them at the end, so the delta carries output and the caller folds
    // input into its own accounting. Documented in the design note.
  };
}

function mapFinishAnthropic(reason: string): string {
  if (reason === "tool_use" || reason === "tool_calls") return "tool_use";
  if (reason === "max_tokens" || reason === "length") return "max_tokens";
  return "end_turn";
}

/** OpenAI Responses: `response.*` named events. */
function responsesSerializer(): StreamSerializer {
  const id = `resp_${Math.random().toString(36).slice(2, 14)}`;
  let model = "";
  let seq = 0;
  let outputIndex = 0;
  let reasoningOpen = false;
  let reasoningItemId = "";
  const toolItems = new Set<string>();
  return {
    start(m) {
      model = m;
      return [
        sse("response.created", {
          type: "response.created",
          sequence_number: seq++,
          response: { id, object: "response", model, status: "in_progress", output: [] },
        }),
      ];
    },
    push(ev) {
      const out: SseFrame[] = [];
      if (ev.kind === "thinking_delta") {
        if (!reasoningOpen) {
          reasoningOpen = true;
          reasoningItemId = `rs_${outputIndex}`;
          out.push(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: outputIndex,
              item: { type: "reasoning", id: reasoningItemId, summary: [] },
            }),
          );
        }
        out.push(
          sse("response.reasoning_summary_text.delta", {
            type: "response.reasoning_summary_text.delta",
            sequence_number: seq++,
            item_id: reasoningItemId,
            output_index: outputIndex,
            summary_index: 0,
            delta: ev.text,
          }),
        );
        return out;
      }
      if (ev.kind === "text_delta") {
        if (reasoningOpen) {
          reasoningOpen = false;
          outputIndex += 1;
        }
        out.push(
          sse("response.output_text.delta", {
            type: "response.output_text.delta",
            sequence_number: seq++,
            item_id: `msg_${outputIndex}`,
            output_index: outputIndex,
            content_index: 0,
            delta: ev.text,
          }),
        );
        return out;
      }
      if (ev.kind === "tool_call") {
        if (reasoningOpen) {
          reasoningOpen = false;
          outputIndex += 1;
        }
        if (!toolItems.has(ev.toolCall.id)) {
          toolItems.add(ev.toolCall.id);
          out.push(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: outputIndex,
              item: {
                type: "function_call",
                id: ev.toolCall.id,
                call_id: ev.toolCall.id,
                name: ev.toolCall.name,
                arguments: "",
              },
            }),
          );
        }
        out.push(
          sse("response.function_call_arguments.delta", {
            type: "response.function_call_arguments.delta",
            sequence_number: seq++,
            item_id: ev.toolCall.id,
            output_index: outputIndex,
            delta: JSON.stringify(ev.toolCall.input ?? {}),
          }),
        );
        outputIndex += 1;
        return out;
      }
      return out;
    },
    finish(_reason, usage) {
      return [
        sse("response.completed", {
          type: "response.completed",
          sequence_number: seq++,
          response: {
            id,
            object: "response",
            model,
            status: "completed",
            usage: usage
              ? {
                  input_tokens: usage.input + (usage.cacheRead ?? 0),
                  output_tokens: usage.output,
                  total_tokens: usage.input + (usage.cacheRead ?? 0) + usage.output,
                  input_tokens_details: { cached_tokens: usage.cacheRead ?? 0 },
                }
              : undefined,
          },
        }),
      ];
    },
  };
}

export function createSerializer(dialect: GatewayProtocol): StreamSerializer {
  if (dialect === "anthropic") return anthropicSerializer();
  if (dialect === "openai-responses") return responsesSerializer();
  return chatSerializer();
}

/** Render an SSE frame as the bytes written to the socket. */
export function renderFrame(f: SseFrame): string {
  const head = f.event ? `event: ${f.event}\n` : "";
  return `${head}data: ${f.data}\n\n`;
}

// ---------------------------------------------------------------------------
// Outbound: non-streaming bodies
// ---------------------------------------------------------------------------

export interface ResponsePayload {
  model: string;
  text: string;
  thinking?: string;
  toolCalls: { id: string; name: string; input: unknown }[];
  usage?: UsageInfo;
  finishReason: string;
}

/** Build the complete (non-streaming) response body in the client's dialect.
 * Clients that send `stream: false` never see SSE, so this has to exist
 * separately from the serializers. */
export function buildResponseBody(dialect: GatewayProtocol, p: ResponsePayload): unknown {
  const input = p.usage?.input ?? 0;
  const cached = p.usage?.cacheRead ?? 0;
  const prompt = input + cached;
  const output = p.usage?.output ?? 0;

  if (dialect === "anthropic") {
    const content: Record<string, unknown>[] = [];
    if (p.thinking) content.push({ type: "thinking", thinking: p.thinking });
    if (p.text) content.push({ type: "text", text: p.text });
    for (const tc of p.toolCalls) {
      content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.input ?? {} });
    }
    if (content.length === 0) content.push({ type: "text", text: "" });
    return {
      id: `msg_${Math.random().toString(36).slice(2, 14)}`,
      type: "message",
      role: "assistant",
      model: p.model,
      content,
      stop_reason: mapFinishAnthropic(p.finishReason),
      stop_sequence: null,
      usage: {
        input_tokens: prompt,
        output_tokens: output,
        cache_read_input_tokens: cached,
      },
    };
  }

  if (dialect === "openai-responses") {
    const outputItems: Record<string, unknown>[] = [];
    if (p.thinking) {
      outputItems.push({
        type: "reasoning",
        id: `rs_${Math.random().toString(36).slice(2, 12)}`,
        summary: [{ type: "summary_text", text: p.thinking }],
      });
    }
    if (p.text) {
      outputItems.push({
        type: "message",
        id: `msg_${Math.random().toString(36).slice(2, 12)}`,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: p.text, annotations: [] }],
      });
    }
    for (const tc of p.toolCalls) {
      outputItems.push({
        type: "function_call",
        id: tc.id,
        call_id: tc.id,
        name: tc.name,
        arguments: JSON.stringify(tc.input ?? {}),
        status: "completed",
      });
    }
    return {
      id: `resp_${Math.random().toString(36).slice(2, 14)}`,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      model: p.model,
      status: "completed",
      output: outputItems,
      usage: {
        input_tokens: prompt,
        output_tokens: output,
        total_tokens: prompt + output,
        input_tokens_details: { cached_tokens: cached },
      },
    };
  }

  // OpenAI Chat Completions.
  const tool_calls = p.toolCalls.map((tc) => ({
    id: tc.id,
    type: "function",
    function: { name: tc.name, arguments: JSON.stringify(tc.input ?? {}) },
  }));
  return {
    id: `chatcmpl-${Math.random().toString(36).slice(2, 12)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: p.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: p.text || null,
          ...(p.thinking ? { reasoning_content: p.thinking } : {}),
          ...(tool_calls.length > 0 ? { tool_calls } : {}),
        },
        finish_reason: mapFinishChat(p.finishReason),
      },
    ],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: output,
      total_tokens: prompt + output,
      prompt_tokens_details: { cached_tokens: cached },
    },
  };
}
