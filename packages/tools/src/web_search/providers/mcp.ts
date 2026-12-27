import { httpSearchError, SearchProviderError } from "../types.js";

const MAX_RESPONSE_BYTES = 256 * 1024;

interface JsonRpcFailure {
  error?: unknown | undefined;
  result?: unknown | undefined;
  id?: unknown | undefined;
  method?: unknown | undefined;
}

function parseJsonRpcPayload(payload: string): { result?: unknown | undefined; error?: Error | undefined } | undefined {
  const trimmed = payload.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let message: JsonRpcFailure;
  try {
    message = JSON.parse(trimmed) as JsonRpcFailure;
  } catch {
    return undefined;
  }
  if (!message || typeof message !== "object") return undefined;
  if (!("id" in message) || "method" in message) return undefined;
  if (message.error && typeof message.error === "object") {
    const text = (message.error as { message?: unknown | undefined }).message;
    return {
      error: new Error(typeof text === "string" ? text : "MCP request failed"),
    };
  }
  if (!("result" in message)) return undefined;
  return { result: message.result };
}

/** MCP streamable-HTTP endpoints may answer as one JSON document or as SSE.
 * Notifications can precede the response; only an id-bearing message without a
 * method is the tools/call response. */
export function extractMcpJsonRpcResult(body: string): { result?: unknown | undefined; error?: Error | undefined } | undefined {
  const direct = parseJsonRpcPayload(body);
  if (direct) return direct;
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    const parsed = parseJsonRpcPayload(data);
    if (parsed) return parsed;
  }
  return undefined;
}

function badResponse(label: string): SearchProviderError {
  // A syntactically successful but unreadable upstream response is a bad
  // upstream response for fallback purposes, not a user query failure.
  return new SearchProviderError(`${label} returned an unreadable search response`, { status: 502 });
}

export function mcpTextContent(result: unknown): string | undefined {
  const content = (result as { content?: unknown | undefined } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    const text = (item as { text?: unknown | undefined } | undefined)?.text;
    if (typeof text === "string" && text.trim()) return text;
  }
  return undefined;
}

export async function callMcpTool(
  url: string,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    signal,
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "user-agent": "CodePilot",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  if (!res.ok) throw httpSearchError(res);
  const body = await res.text();
  if (body.length > MAX_RESPONSE_BYTES) {
    throw new SearchProviderError(`${tool} response exceeded ${MAX_RESPONSE_BYTES} bytes`, { status: 502 });
  }
  const extracted = extractMcpJsonRpcResult(body);
  if (!extracted) throw badResponse(tool);
  if (extracted.error) {
    throw new SearchProviderError(extracted.error.message, { status: 502 });
  }
  const result = extracted.result as { isError?: unknown | undefined; content?: unknown | undefined } | undefined;
  if (result?.isError === true) {
    throw new SearchProviderError(mcpTextContent(result) ?? `${tool} returned an error`, { status: 502, mcpToolError: true });
  }
  if (result === undefined) throw badResponse(tool);
  return result;
}
