// Wire-dialect recognition for the single gateway endpoint.
//
// The gateway exposes ONE path; the dialect is a property of the request body,
// not of the URL (docs/design/L-local-models-and-gateway.md, D13). Everything
// that follows — body parsing, error shape, SSE event names — keys off the
// verdict produced here, so this decision must be unambiguous.
//
// Ordering matters. The tool-schema shape is the strongest signal because an
// agentic client almost always sends tools, and the three dialects disagree
// about their structure at the same nesting level. `max_tokens` is deliberately
// NOT a signal: Anthropic and Chat both have it.

import type { GatewayProtocol } from "@codepilot/core";

export const GATEWAY_DIALECTS: readonly GatewayProtocol[] = [
  "openai-chat",
  "anthropic",
  "openai-responses",
];

export function isDialect(v: unknown): v is GatewayProtocol {
  return typeof v === "string" && (GATEWAY_DIALECTS as readonly string[]).includes(v);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Anthropic content blocks that have no OpenAI counterpart. */
const ANTHROPIC_BLOCK_TYPES = new Set(["tool_use", "tool_result", "thinking", "redacted_thinking"]);

function anyBlockHasType(messages: unknown, types: Set<string>): boolean {
  for (const m of asArray(messages)) {
    if (!isObject(m)) continue;
    for (const block of asArray(m.content)) {
      if (isObject(block) && typeof block.type === "string" && types.has(block.type)) return true;
    }
  }
  return false;
}

/** Every tool entry agreeing on `pred` (and the list being non-empty). */
function allToolsMatch(tools: unknown, pred: (t: Record<string, unknown>) => boolean): boolean {
  const list = asArray(tools);
  if (list.length === 0) return false;
  return list.every((t) => isObject(t) && pred(t));
}

export interface DetectInput {
  body: unknown;
  /** Lower-cased header lookup; values are the raw header strings. */
  headers: Record<string, string | string[] | undefined>;
  /** `?dialect=` override, already validated by the caller. */
  explicit?: string;
}

function headerString(headers: DetectInput["headers"], name: string): string | undefined {
  const v = headers[name];
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v[0];
  return undefined;
}

/**
 * Decide which dialect a request speaks. Returns `undefined` only when the
 * body is not an object at all (caller turns that into a bad-request error).
 *
 * `detectDialect` never throws: a malformed body must produce a clean 400 in
 * the caller's dialect of choice, not an exception here.
 */
export function detectDialect(input: DetectInput): GatewayProtocol | undefined {
  const { body, headers } = input;

  // 1. Explicit override (curl debugging, and the escape hatch for genuinely
  //    ambiguous bodies).
  const explicit =
    input.explicit ??
    headerString(headers, "x-codepilot-dialect") ??
    undefined;
  if (isDialect(explicit)) return explicit;

  if (!isObject(body)) return undefined;

  const messages = body.messages;
  const inputField = body.input;

  // 2. Responses API: a top-level `input` with no `messages`. Neither of the
  //    other two dialects has an `input` field.
  if (inputField !== undefined && messages === undefined) return "openai-responses";

  // 3. Anthropic-only content blocks, or a top-level `system` string. Chat puts
  //    system *inside* messages, so a top-level `system` is Anthropic-only.
  if (typeof body.system === "string" || Array.isArray(body.system)) return "anthropic";
  if (anyBlockHasType(messages, ANTHROPIC_BLOCK_TYPES)) return "anthropic";

  // 4/5. Tool schema shape — the strongest signal.
  if (allToolsMatch(body.tools, (t) => t.input_schema !== undefined)) return "anthropic";
  if (
    allToolsMatch(body.tools, (t) => {
      if (t.type !== "function") return false;
      // Chat nests the definition under `function`; Responses flattens it.
      return isObject(t.function);
    })
  ) {
    return "openai-chat";
  }
  if (
    allToolsMatch(body.tools, (t) => t.type === "function" && t.function === undefined)
  ) {
    return "openai-responses";
  }

  // 6. Chat-only content block / inline system role.
  if (anyBlockHasType(messages, new Set(["image_url", "input_image"]))) return "openai-chat";
  if (asArray(messages).some((m) => isObject(m) && m.role === "system")) return "openai-chat";

  // 7. No structural signal: fall back to headers, then to the most common
  //    dialect.
  if (
    headerString(headers, "anthropic-version") !== undefined ||
    headerString(headers, "x-api-key") !== undefined
  ) {
    return "anthropic";
  }
  return "openai-chat";
}
