/**
 * Stream serializers: canonical events into per-dialect SSE frames. Split from
 * gateway/translate.ts.
 */

import { type GatewayProtocol, type StreamEvent, type UsageInfo } from "@codepilot/core";

// ---------------------------------------------------------------------------
// Outbound: SSE frames
// ---------------------------------------------------------------------------

export interface SseFrame {
  /** `event:` name; omitted for Chat, which uses bare `data:` frames. */
  event?: string | undefined;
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
                function: {
                  name: ev.toolCall.name,
                  arguments: JSON.stringify(ev.toolCall.input ?? {}),
                },
              },
            ],
          }),
        ];
      }
      if (ev.kind === "error") {
        return [
          sse(undefined, {
            error: { message: ev.message, type: "upstream_error" },
          }),
        ];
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

export function mapFinishChat(reason: string): string {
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
              content_block: {
                type: "tool_use",
                id: ev.toolCallId,
                name: "",
                input: {},
              },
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
              content_block: {
                type: "tool_use",
                id: ev.toolCall.id,
                name: ev.toolCall.name,
                input: {},
              },
            }),
          );
          index = bi + 1;
        }
        out.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index: bi,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify(ev.toolCall.input ?? {}),
            },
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
        frames.push(
          sse("content_block_stop", {
            type: "content_block_stop",
            index: closeIndex,
          }),
        );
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
    // Anthropic reports input tokens on message_start; we only learn them at
    // the end, so the delta carries output and the caller folds input into its
    // own accounting.
  };
}

export function mapFinishAnthropic(reason: string): string {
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
          response: {
            id,
            object: "response",
            model,
            status: "in_progress",
            output: [],
          },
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
