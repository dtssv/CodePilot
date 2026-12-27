// Anthropic wire conversion: ProviderMessage/ProviderToolDef to the Messages
// API shape — runtime-context peeling, cache-breakpoint marking, role merging.
// Pure conversion, no transport or lifecycle.

import type { ProviderMessage, ProviderMessageContent, ProviderToolDef } from "@codepilot/contracts/chatProvider.js";
import { mergeAdjacentRoles } from "@codepilot/contracts/chatProvider.js";
import { contentHasRuntimeContext } from "./runtimeContext.js";

export function toAnthropicTool(
  tool: ProviderToolDef,
  attachCacheControl: boolean,
  cacheControl: { type: "ephemeral"; ttl?: "1h" | undefined },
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
 * Returned notes ride an uncached trailing user message so `system` stays
 * byte-stable and the cache breakpoint sits before the volatile tail.
 */
export function peelRuntimeContextMessages(messages: ProviderMessage[]): {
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
    } else if (c.type === "audio") {
      // The Anthropic Messages API has no audio input content block. Replace
      // the attachment with an explicit note instead of silently dropping it.
      content.push({
        type: "text",
        text: `[audio attachment omitted: the Anthropic Messages API does not accept audio input (${c.mediaType})]`,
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
      content.push({
        type: "thinking",
        thinking: c.text,
        signature: c.signature,
      });
    }
  }
  return { role: m.role, content };
}

/**
 * Place cache breakpoints on the stable conversation-history prefix (skipping
 * the volatile `<runtime_context>` + current user turn), filling whatever the
 * system + tool breakpoints left unused. Returns breakpoints placed.
 */
export function markConversationCache(
  messages: Array<Record<string, unknown>>,
  enabled: boolean,
  cacheControl: { type: "ephemeral"; ttl?: "1h" | undefined },
  budget: number,
): number {
  if (!enabled || budget <= 0 || messages.length < 2) return 0;
  const isVolatile = (m: Record<string, unknown>): boolean => {
    const content = m.content as Array<{ type?: string | undefined; text?: string | undefined }> | undefined;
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
  // Walk backward from the current turn, skipping the volatile tail, and
  // mark up to `budget` stable messages. A trailing runtime_context user
  // message is outside the cached prefix, so skip it before the current turn.
  let placed = 0;
  let idx = messages.length - 1;
  while (idx >= 0 && isVolatile(messages[idx]!)) idx--;
  if (idx === messages.length - 1) idx--; // skip the current turn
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
export function mergeConsecutiveRoles(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return mergeAdjacentRoles(messages, (prev, cur) => {
    if (prev.role !== cur.role || !Array.isArray(prev.content) || !Array.isArray(cur.content)) {
      return false;
    }
    if (prev.role === "user" && (contentHasRuntimeContext(prev.content) || contentHasRuntimeContext(cur.content))) {
      return false;
    }
    prev.content = [...(prev.content as unknown[]), ...(cur.content as unknown[])];
    return true;
  });
}
