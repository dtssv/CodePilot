// Wire rules of the stateless MCP revision (2026-07-28): per-request client
// metadata in `_meta` instead of an initialize handshake, the `server/discover`
// probe, and the error codes only servers of that revision send.

/** The stateless protocol revision this client speaks. */
export const MCP_STATELESS_PROTOCOL_VERSION = "2026-07-28";

/** Error codes MCP 2026-07-28 reserves: -32020 header mismatch, -32021 missing
 * required client capability, -32022 unsupported protocol version. Only
 * servers of that revision send them, so they identify one in an initialize
 * rejection. */
export const MCP_STATELESS_ERROR_CODES: readonly number[] = [-32020, -32021, -32022];

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface StatelessClientMeta {
  clientInfo: { name: string; version: string };
  clientCapabilities: Record<string, unknown>;
}

/** Add the stateless revision's per-request client metadata to a params
 * object, keeping any `_meta` keys the caller set. Every request and
 * notification to a stateless server declares the revision, the client, and
 * its capabilities — that is what replaces the initialize handshake. */
export function withStatelessMeta(params: unknown, meta: StatelessClientMeta): Record<string, unknown> {
  const base = isObject(params) ? params : {};
  const existing = isObject(base._meta) ? base._meta : {};
  return {
    ...base,
    _meta: {
      ...existing,
      "io.modelcontextprotocol/protocolVersion": MCP_STATELESS_PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientInfo": meta.clientInfo,
      "io.modelcontextprotocol/clientCapabilities": meta.clientCapabilities,
    },
  };
}

interface DiscoverResult {
  supportedVersions: string[];
  capabilities: {
    tools?: { listChanged?: boolean | undefined } | undefined;
    resources?: unknown | undefined;
    prompts?: unknown | undefined;
  };
  instructions?: string | undefined;
  serverInfo?: { name: string; version?: string | undefined } | undefined;
}

/** Validate a `server/discover` result (wire input). The server SHOULD name
 * itself in `_meta` but need not. Throws on a malformed answer — a discovery
 * the client cannot understand is no discovery. */
export function validateDiscoverResult(value: unknown): DiscoverResult {
  if (
    !isObject(value) ||
    !Array.isArray(value.supportedVersions) ||
    !value.supportedVersions.every((v) => typeof v === "string") ||
    !isObject(value.capabilities) ||
    (value.instructions !== undefined && typeof value.instructions !== "string")
  ) {
    throw new Error("Invalid MCP server/discover result");
  }
  const meta = isObject(value._meta) ? value._meta : undefined;
  const info = meta?.["io.modelcontextprotocol/serverInfo"];
  return {
    supportedVersions: value.supportedVersions as string[],
    capabilities: value.capabilities as DiscoverResult["capabilities"],
    ...(typeof value.instructions === "string" ? { instructions: value.instructions } : {}),
    ...(isObject(info) && typeof info.name === "string"
      ? {
          serverInfo: {
            name: info.name,
            ...(typeof info.version === "string" ? { version: info.version } : {}),
          },
        }
      : {}),
  };
}

/** What a failed `initialize` says about the server. `stateless`: the
 * rejection carries an error code only servers of the stateless revision
 * send. `unknown`: a JSON-RPC error answer without one (older servers reject
 * requests they do not know their own way). `undefined`: not a rejection at
 * all — a network failure or timeout, where probing makes no sense. */
export function classifyInitializeRejection(error: unknown): "stateless" | "unknown" | undefined {
  const code = (error as { code?: unknown | undefined })?.code;
  if (typeof code !== "number") return undefined;
  // JSON-RPC's own method-not-found means a pre-stateless server that simply
  // never heard of initialize's successors either way.
  if (MCP_STATELESS_ERROR_CODES.includes(code)) return "stateless";
  return "unknown";
}

/** An `initialize` handshake the server refused. Carries the rejection and
 * the outcome of the `server/discover` probe that ran after it, so the caller
 * can decide whether a fresh process is worth trying (stdio servers that only
 * speak the stateless revision may exit or refuse discovery on a process that
 * saw `initialize`). */
export class McpInitializeRejectedError extends Error {
  readonly rejection: "stateless" | "unknown";
  readonly discoverError: unknown;
  constructor(message: string, rejection: "stateless" | "unknown", discoverError: unknown) {
    super(message);
    this.name = "McpInitializeRejectedError";
    this.rejection = rejection;
    this.discoverError = discoverError;
  }
}

/** Read the `resultType` of a stateless result. Results without one are
 * complete; `input_required` means the server asks for input (elicitation or
 * sampling) before the call can finish. */
export function readStatelessResultType(value: unknown): "complete" | "input_required" | "extension" {
  if (!isObject(value)) return "complete";
  const rt = value.resultType;
  if (rt === undefined || rt === "complete") return "complete";
  if (rt === "input_required") return "input_required";
  return "extension";
}
