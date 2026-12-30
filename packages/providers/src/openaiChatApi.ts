// Chat Completions dialect: ProviderMessage[] → OpenAI /v1/chat/completions
// message and request-body translation, including tool definitions and
// reasoning-effort wiring.

import type { ProviderMessage, ProviderMessageContent, ProviderToolDef, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { mergeAdjacentRoles } from "@codepilot/contracts/chatProvider.js";
import { clampExplicitMaxTokensToHardCap } from "./outputBudget.js";
import { applyEffortWire, applyToggleWire } from "./reasoningWire.js";
import { contentHasRuntimeContext } from "./runtimeContext.js";

function chatAudioFormat(mediaType: string): "wav" | "mp3" | undefined {
  const normalized = mediaType.toLowerCase();
  if (normalized === "audio/wav" || normalized === "audio/x-wav") return "wav";
  if (normalized === "audio/mpeg" || normalized === "audio/mp3") return "mp3";
  return undefined;
}

export function buildOpenAIMessages(systemPrompt: string | undefined, messages: ProviderMessage[]): unknown[] {
  const out: unknown[] = [];
  if (systemPrompt) out.push({ role: "system", content: systemPrompt });
  // Once the conversation has started, a later `system` message is demoted to
  // `user` (some backends like GLM-5.2 reject a non-leading system). A leading
  // system is unaffected.
  let conversationStarted = false;
  // Prior-turn reasoning is model-private scratch work: replay it only inside
  // the current user turn (including tool-loop continuations). Sending old
  // reasoning_content back on every later turn inflates prompt input on
  // OpenAI-compatible gateways that count it.
  let lastUserTurnIndex = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    const content = m.content as unknown;
    if (typeof content === "string") {
      if (content.trim().length > 0) lastUserTurnIndex = i;
    } else if (Array.isArray(content) && content.some((c: { type?: string }) => c.type !== "tool_result")) {
      // A user message containing anything besides tool results starts a new
      // turn (text, image, document, audio). Tool-result-only messages are
      // continuations inside the active tool loop.
      lastUserTurnIndex = i;
    }
  }
  for (let index = 0; index < messages.length; index++) {
    const m = messages[index]!;
    if (m.role === "system") {
      const text = m.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      if (text)
        out.push({
          role: conversationStarted ? "user" : "system",
          content: text,
        });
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
          parts.push({
            type: "file",
            file: {
              filename: c.fileName ?? "document.pdf",
              file_data: `data:${c.mediaType};base64,${c.base64}`,
            },
          });
        } else if (c.type === "audio") {
          // Chat Completions input_audio supports wav and mp3 only. Other
          // formats keep an explicit omission note instead of being dropped.
          const format = chatAudioFormat(c.mediaType);
          if (format) {
            parts.push({
              type: "input_audio",
              input_audio: { data: c.base64, format },
            });
          } else {
            parts.push({
              type: "text",
              text: `[audio attachment omitted: Chat Completions input_audio accepts wav or mp3, got ${c.mediaType}]`,
            });
          }
        }
      }
      if (parts.length === 0) continue;
      if (parts.length === 1 && (parts[0] as { type: string }).type === "text") {
        out.push({
          role: "user",
          content: (parts[0] as { text: string }).text,
        });
      } else {
        out.push({ role: "user", content: parts });
      }
      continue;
    }
    if (m.role === "assistant") {
      const contentParts: string[] = [];
      const reasoningParts: string[] = [];
      const toolCalls: unknown[] = [];
      const toolResults: {
        id: string;
        content: string;
        isError?: boolean | undefined;
      }[] = [];
      for (const c of m.content as ProviderMessageContent[]) {
        if (c.type === "reasoning") {
          if (c.text.length > 0 && (lastUserTurnIndex < 0 || index >= lastUserTurnIndex)) reasoningParts.push(c.text);
        } else if (c.type === "text") {
          if (c.text.length > 0) contentParts.push(c.text);
        } else if (c.type === "tool_use") {
          toolCalls.push({
            id: c.id,
            type: "function",
            function: {
              name: c.name,
              arguments: typeof c.input === "string" ? c.input : JSON.stringify(c.input ?? {}),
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
      if (reasoningParts.length > 0) msg.reasoning_content = reasoningParts.join("");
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
    const prev = prevRaw as {
      role?: string | undefined;
      content?: unknown | undefined;
    };
    const cur = curRaw as {
      role?: string | undefined;
      content?: unknown | undefined;
    };
    if (prev.role !== cur.role || (cur.role !== "system" && cur.role !== "user")) return false;
    // Keep volatile runtime as a separate trailing message for prefix cache.
    if (cur.role === "user" && (contentHasRuntimeContext(cur.content) || contentHasRuntimeContext(prev.content))) {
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
export function buildChatBody(opts: StreamChatOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: opts.model,
    stream: true,
    stream_options: { include_usage: true },
    messages: buildOpenAIMessages(opts.systemPrompt, opts.messages),
  };
  const maxTokens = clampExplicitMaxTokensToHardCap(opts.maxTokens, opts.maxOutputTokens);
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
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
