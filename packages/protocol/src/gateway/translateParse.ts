/**
 * Gateway request parsing: Anthropic/OpenAI-chat/OpenAI-responses dialects into
 * the canonical ParsedRequest. Split from gateway/translate.ts.
 */

import { type GatewayProtocol, type ProviderMessage, type ProviderMessageContent, type ProviderToolDef, type ReasoningEffort } from "@codepilot/core";

const REASONING_EFFORTS = new Set<string>(["minimal", "low", "medium", "high", "xhigh", "max"]);

function parseReasoningEffort(v: unknown): ReasoningEffort | undefined {
  return typeof v === "string" && REASONING_EFFORTS.has(v) ? (v as ReasoningEffort) : undefined;
}

export interface ParsedRequest {
  /** Upstream model id the client asked for (may be a route alias). */
  model: string;
  system?: string | undefined;
  systemBlocks?: string[] | undefined;
  messages: ProviderMessage[];
  tools?: ProviderToolDef[] | undefined;
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  stream: boolean;
  /** Chat/Responses: `tool_choice`; Anthropic: `tool_choice`. Normalised to
   * the internal vocabulary the providers understand. */
  toolChoice?: "auto" | "none" | "required" | undefined;
  /** Requested reasoning effort level from Chat (`reasoning_effort`) or Responses (`reasoning.effort`). */
  reasoningEffort?: ReasoningEffort | undefined;
  /** Requested extended-thinking token budget from Anthropic (`thinking.budget_tokens`). */
  thinkingBudget?: number | undefined;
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
      out.push({
        type: "tool_use",
        id,
        name: fn.name,
        input: parseJsonObject(fn.arguments),
      });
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
          content.push({
            type: "tool_use",
            id: str(block.id)!,
            name: block.name,
            input: block.input ?? {},
          });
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
    tools.push({
      name,
      description: str(t.description) ?? "",
      inputSchema: schema,
    });
  }

  const tc = body.tool_choice;
  let toolChoice: ParsedRequest["toolChoice"];
  if (isObject(tc)) toolChoice = "required";
  else if (tc === "any") toolChoice = "required";
  else if (tc === "none") toolChoice = "none";
  else if (tc === "auto") toolChoice = "auto";

  const thinkingBudget = isObject(body.thinking) && body.thinking.type === "enabled" ? num(body.thinking.budget_tokens) : undefined;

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
        content.push({
          type: "tool_result",
          toolCallId: id,
          content: textOf(m.content),
        });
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
    tools.push({
      name,
      description: str(fn.description) ?? "",
      inputSchema: schema,
    });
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
          content: [
            {
              type: "tool_result",
              toolCallId: str(item.call_id)!,
              content: textOf(item.output),
            },
          ],
        });
        continue;
      }
      if (item.type === "function_call" && str(item.call_id) && typeof item.name === "string") {
        messages.push({
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: str(item.call_id)!,
              name: item.name,
              input: parseJsonObject(item.arguments),
            },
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
                mediaType: url.slice(5, comma).split(";")[0] || "image/png",
                base64: url.slice(comma + 1),
              });
            }
          }
        }
      }
      if (content.length > 0) {
        messages.push({
          role: role === "assistant" ? "assistant" : "user",
          content,
        });
      }
    }
  }

  const tools: ProviderToolDef[] = [];
  for (const t of asArray(body.tools)) {
    if (!isObject(t)) continue;
    const name = str(t.name);
    const schema = t.parameters;
    if (!name || !isObject(schema)) continue;
    tools.push({
      name,
      description: str(t.description) ?? "",
      inputSchema: schema,
    });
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
