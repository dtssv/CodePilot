/**
 * Non-stream response body construction. Split from gateway/translate.ts.
 */

import { type GatewayProtocol, type UsageInfo } from "@codepilot/core";
import { mapFinishAnthropic, mapFinishChat } from "./translateSerialize.js";

// ---------------------------------------------------------------------------
// Outbound: non-streaming bodies
// ---------------------------------------------------------------------------

export interface ResponsePayload {
  model: string;
  text: string;
  thinking?: string | undefined;
  toolCalls: { id: string; name: string; input: unknown }[];
  usage?: UsageInfo | undefined;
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
      content.push({
        type: "tool_use",
        id: tc.id,
        name: tc.name,
        input: tc.input ?? {},
      });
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
