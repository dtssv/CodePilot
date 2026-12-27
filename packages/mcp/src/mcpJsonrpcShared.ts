// Shared JSON-RPC envelope types, protocol negotiation, and small wire-shape
// helpers used by the stateful client base and by transports.

import type { McpToolAnnotations } from "./mcpTypes.js";

/** Protocol error for mirrored-header/body mismatch on the stateless revision. */
export const HEADER_MISMATCH_ERROR_CODE = -32020;

// ---------------------------------------------------------------------------
// JSON-RPC envelope types
// ---------------------------------------------------------------------------

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  /** Present for requests; omitted for notifications (JSON-RPC 2.0). */
  id?: number | string | undefined;
  method: string;
  params?: unknown | undefined;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string | undefined;
  result?: unknown | undefined;
  error?: { code: number; message: string; data?: unknown | undefined } | undefined;
  // Server-initiated requests (elicitation/sampling) carry method+params.
  method?: string | undefined;
  params?: unknown | undefined;
}

/** Normalize a server's self-reported tool annotations to only the hints that
 * are explicitly boolean `true`. Any other shape (absent, null, non-boolean) is
 * dropped, so a hint can never silently change behaviour unless the server
 * clearly asserted it. The one exception is an explicit `destructiveHint:
 * false`: the MCP default for that hint is `true` (an un-annotated write tool
 * asks), so a literal `false` is kept — it is the only way to opt out.
 * Returns `undefined` when no usable hint is present (keeps the descriptor
 * clean and the "unknown" case explicit). */
export function pickBoolHints(
  a:
    | {
        readOnlyHint?: unknown | undefined;
        destructiveHint?: unknown | undefined;
        idempotentHint?: unknown | undefined;
        openWorldHint?: unknown | undefined;
      }
    | undefined,
): import("./mcpTypes.js").McpToolAnnotations | undefined {
  if (!a || typeof a !== "object") return undefined;
  const out: McpToolAnnotations = {};
  if (a.readOnlyHint === true) out.readOnlyHint = true;
  if (a.destructiveHint === true || a.destructiveHint === false) {
    out.destructiveHint = a.destructiveHint;
  }
  if (a.idempotentHint === true) out.idempotentHint = true;
  if (a.openWorldHint === true) out.openWorldHint = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Default wall-clock ceiling for a single MCP tool/resource/prompt call. */
export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 60_000;
/** Default wall-clock ceiling for initialize + list discovery. */
export const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 120_000;
/** MCP protocol revisions this client speaks, newest first. `initialize`
 * offers the first; the server answers with the revision it will use. */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const MCP_LATEST_PROTOCOL_VERSION = MCP_SUPPORTED_PROTOCOL_VERSIONS[0]!;

/** Validate the revision a server answered `initialize` with. Missing →
 * `null` (pre-negotiation server; HTTP then sends no version header, which
 * servers read as 2025-03-26). A date-stamped revision NEWER than the newest
 * we implement clamps down to it — the protocol is additive, so we speak the
 * revision we offered rather than refuse a server that is simply from the
 * future. Anything else (unknown older revision, malformed value) throws:
 * better to disconnect than to guess at a dialect. */
export function negotiateProtocolVersion(serverVersion: unknown): string | null {
  if (serverVersion === undefined || serverVersion === null || serverVersion === "") return null;
  if (typeof serverVersion === "string") {
    if (MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(serverVersion)) return serverVersion;
    if (/^\d{4}-\d{2}-\d{2}$/.test(serverVersion) && serverVersion > MCP_LATEST_PROTOCOL_VERSION) {
      return MCP_LATEST_PROTOCOL_VERSION;
    }
  }
  throw new Error(`unsupported MCP protocol version ${JSON.stringify(serverVersion)} ` + `(client supports ${MCP_SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`);
}

/** Max pages when following `nextCursor` on tools/resources/prompts list. */
export const MCP_LIST_MAX_PAGES = 50;
/** Soft cap on total listed items across pages (safety against runaway servers). */
export const MCP_LIST_MAX_ITEMS = 10_000;

/** A request that exceeded its wall-clock timeout. Distinguished from server
 * refusals: a server that never answers `server/discover` ignores requests it
 * does not know, which is what legacy servers do — not a stateless signal. */
export class McpRequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpRequestTimeoutError";
  }
}
