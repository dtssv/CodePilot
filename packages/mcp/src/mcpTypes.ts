// Shared types for the MCP (Model Context Protocol) client.
//
// Defines the public type surface used by every transport (stdio / SSE /
// Streamable HTTP) and the McpManager, so transports share one stable header
// without circular imports; `mcp.ts` re-exports everything for back-compat.

import type { McpServerConfig } from "@codepilot/contracts/config.js";

// Re-export the base config type so transport sub-modules can import all MCP
// config shapes from one place (`./mcpTypes.js`).
export type { McpServerConfig };

// ---------------------------------------------------------------------------
// Tool-name normalization (64-char limit + hash collision prevention)
// ---------------------------------------------------------------------------

/**
 * Max length for a normalized MCP tool name. Provider function-name limits are
 * ~64 chars; longer names are truncated, with a short hash of the full name
 * appended to avoid collisions between names sharing a prefix.
 */
export const MCP_TOOL_NAME_MAX_LENGTH = 64;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Behaviour hints a server may attach to a tool (MCP `tool.annotations`).
 * These are SELF-REPORTED by the server and therefore untrusted: honour them
 * only to make approval STRICTER (a self-declared destructive tool asks) or
 * where a relaxation has no security effect — never to bypass a safety floor.
 * A lying server can only omit a hint, not gain privilege by setting one. */
export interface McpToolAnnotations {
  /** The tool does not modify its environment. */
  readOnlyHint?: boolean | undefined;
  /** The tool may perform destructive updates (only meaningful when not read-only). */
  destructiveHint?: boolean | undefined;
  /** Repeated calls with the same args have no additional effect. */
  idempotentHint?: boolean | undefined;
  /** The tool interacts with an open, external world (e.g. the internet). */
  openWorldHint?: boolean | undefined;
}

/** A tool advertised by an MCP server. */
export interface McpToolDescriptor {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Server-declared result contract (MCP spec: tools may carry outputSchema);
   * when present, results' structuredContent is validated against it. */
  outputSchema?: Record<string, unknown> | undefined;
  /** Self-reported behaviour hints; see {@link McpToolAnnotations}. */
  annotations?: McpToolAnnotations | undefined;
}

export interface McpInvokeRequest {
  name: string;
  arguments: Record<string, unknown>;
  signal?: AbortSignal | undefined;
}

export interface McpInvokeResult {
  content: string;
  isError?: boolean | undefined;
  /** Server-produced structured payload, passed through unvalidated at this
   * layer — validation against the tool's outputSchema happens at the kernel
   * execution boundary. Never sanitized: it is data for programmatic
   * consumers and never enters the model transcript. */
  structuredContent?: unknown | undefined;
  images?: { mediaType: string; base64: string }[] | undefined;
  audio?: { mediaType: string; base64: string }[] | undefined;
}

/** A resource advertised by an MCP server: the JSON shape of the
 * `resources/list` response. */
export interface McpResourceDescriptor {
  server: string;
  uri: string;
  name: string;
  description?: string | undefined;
  mimeType?: string | undefined;
}

/** A prompt advertised by an MCP server. */
export interface McpPromptDescriptor {
  server: string;
  name: string;
  description?: string | undefined;
  arguments?:
    | Array<{
        name: string;
        description?: string | undefined;
        required?: boolean | undefined;
      }>
    | undefined;
}

/** Result of a `resources/read` call. */
export interface McpResourceReadResult {
  contents: Array<{
    uri: string;
    mimeType?: string | undefined;
    text?: string | undefined;
    blob?: string | undefined; // base64
  }>;
}

/** Per-server startup failure. Returned by `McpManager.startErrors`. */
export interface McpStartError {
  server: string;
  message: string;
}

/** A unified client interface — both transports implement it. */
export interface McpClient {
  /** Display name of the server (the key in the config map). */
  readonly serverName: string;
  /** Start the transport and complete the `initialize` handshake. */
  start(): Promise<void>;
  /** Shut the transport down. Safe to call multiple times. */
  stop(): Promise<void>;
  /** Tools advertised by the server (cached after `start`). */
  listTools(): McpToolDescriptor[];
  /** Invoke a tool by name with the given arguments. */
  invokeTool(req: McpInvokeRequest): Promise<McpInvokeResult>;
  /** Resources advertised by the server. May be empty if the server does
   * not implement the resources capability. */
  listResources(): McpResourceDescriptor[];
  /** Read a resource by URI. Throws if the server returns an error. */
  readResource(uri: string): Promise<McpResourceReadResult>;
  /** Prompts advertised by the server. May be empty. */
  listPrompts(): McpPromptDescriptor[];
  /** Render a prompt by name with the given arguments. */
  getPrompt(name: string, args?: Record<string, string>): Promise<unknown>;
  /** Liveness probe: resolves when the server answers, rejects otherwise.
   * Transports that transparently respawn (stdio) may self-heal inside the
   * probe — success then means "healthy now", which is the answer a heartbeat
   * actually needs. */
  ping(timeoutMs?: number): Promise<void>;
  /** Install a handler for server-initiated requests (elicitation,
   * sampling). When unset, such requests are rejected. */
  setServerRequestHandler(h: McpServerRequestHandler | null): void;
  /** Install a handler invoked when the server announces a tool-list change
   * (`notifications/tools/list_changed`); the cached tool list is refreshed
   * before the handler runs so `listTools()` returns the new set. Optional:
   * transports that cannot receive notifications may omit it. */
  setToolsChangedHandler?(h: ((server: string) => void) | null): void;
  /** Install a handler for server notifications the client does not act on
   * internally (i.e. not the list_changed cache refreshes). Optional:
   * transports that cannot receive notifications may omit it. */
  setNotificationHandler?(h: ((server: string, method: string, params: unknown) => void) | null): void;
  /** Tune the per-request timeout. Optional: transports with fixed timeouts
   * may omit it. */
  setRequestTimeoutMs?(ms: number): void;
  /** Tune the startup handshake timeout. Optional. */
  setStartupTimeoutMs?(ms: number): void;
  /** Enable or disable reverse (server-initiated) requests. Optional. */
  setClientReverseRequests?(enabled: boolean): void;
  setOfferedProtocolVersion?(version: string): void;
  /** Server instructions captured during initialize, if the server sent any. */
  getInstructions?(): string | null;
  /** Recent stderr output for spawn-failure diagnosis. Optional: only
   * subprocess transports have a stderr to tail. */
  getStderrTail?(): string;
}

// ---------------------------------------------------------------------------
// Server-config types (stdio form is the original, exported from types.ts;
// SSE form is new and lives here so we don't have to touch types.ts).
// ---------------------------------------------------------------------------

/** Stdio MCP server — spawns `command` with `args`, talks JSON-RPC over its
 * stdio. The shape is what `McpServerConfig` in `types.ts` already is. */
export type McpStdioServerConfig = McpServerConfig;

/** SSE MCP server — POSTs JSON-RPC to `url`, opens a long-lived GET for the
 * per-session event stream returned in the `initialize` response. */
export interface McpSseServerConfig {
  type: "sse";
  url: string;
  /** Optional HTTP headers (e.g. Authorization). */
  headers?: Record<string, string> | undefined;
  /** Protocol revision preference; omitted probes legacy first. */
  protocol?: "2026-07-28" | undefined;
}

/** Discriminated union of all supported server-config shapes. We treat a
 * config object with a `type: "sse"` as SSE, `type: "http"` as Streamable
 * HTTP, anything else as stdio. This keeps existing configs (which have no
 * `type` field) backward compatible. */
/** Exposure control is transport-independent: how the server's tools reach
 * the model, with per-tool overrides keyed by exact name or `*` pattern. */
interface McpExposureFields {
  exposure?: "direct" | "codemode" | "deferred" | "hidden" | undefined;
  toolExposure?: Record<string, "direct" | "codemode" | "deferred" | "hidden"> | undefined;
}

export type McpServerConfigEntry =
  | (McpStdioServerConfig & McpExposureFields)
  | (McpSseServerConfig & McpExposureFields)
  | (McpHttpServerConfig & McpExposureFields);

/** Streamable HTTP MCP server (MCP 2025-03-26): a single endpoint that
 * answers POSTs with either JSON or an SSE stream, tracks sessions via the
 * `mcp-session-id` header, and accepts DELETE to end the session. */
export interface McpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string> | undefined;
  /** Protocol revision preference; omitted probes legacy first. */
  protocol?: "2026-07-28" | undefined;
}

/** Type guard. */
export function isMcpSseConfig(cfg: McpServerConfigEntry): cfg is McpSseServerConfig {
  return Boolean(cfg) && (cfg as McpSseServerConfig).type === "sse";
}

/** Type guard. */
export function isMcpHttpConfig(cfg: McpServerConfigEntry): cfg is McpHttpServerConfig {
  return Boolean(cfg) && (cfg as McpHttpServerConfig).type === "http";
}

// ---------------------------------------------------------------------------
// Reverse-request (elicitation / sampling) types
// ---------------------------------------------------------------------------

/**
 * Handler for server-initiated (reverse) requests such as
 * `elicitation/create` and `sampling/createMessage`. Returning a value
 * resolves the request; throwing rejects it with a JSON-RPC error.
 */
export type McpServerRequestHandler = (serverName: string, method: string, params: unknown) => Promise<unknown>;

/** Result shape for an `elicitation/create` response. */
export interface McpElicitationResult {
  /** The user's action: "accept" to return the data, "decline" to refuse
   * without data, "cancel" to abort the request entirely. */
  action: "accept" | "decline" | "cancel";
  /** The elicited data, when `action === "accept"`. Spec field is `content`. */
  content?: Record<string, unknown> | undefined;
  /** @deprecated Use `content`. Kept so older handlers that returned `data` still type-check. */
  data?: Record<string, unknown> | undefined;
}

/** Result shape for a `sampling/createMessage` response. */
export interface McpSamplingResult {
  role: "assistant";
  content: { type: "text"; text: string } | { type: "image"; data: string; mimeType?: string | undefined };
  /** Provider-specific model identifier that produced the message. */
  model?: string | undefined;
  /** Optional stop reason. */
  stopReason?: "end_turn" | "stop_sequence" | "max_tokens" | string | undefined;
}

// ---------------------------------------------------------------------------
// Transport context (OAuth host hook)
// ---------------------------------------------------------------------------

/** Context passed to every transport, used for OAuth on remote servers. */
export interface McpTransportContext {
  /** The working directory, for token persistence. */
  cwd: string;
  /** Host hook to open the OAuth authorization URL. If null, OAuth is
   * disabled and remote servers requiring auth surface 401s as errors. */
  openAuthUrl: ((server: string, url: string) => void | Promise<void>) | null;
  /** Session sandbox config; stdio servers run under a policy derived from it
   * (absent → servers spawn unsandboxed). */
  sandbox?: import("@codepilot/contracts/permissions.js").SandboxConfig | undefined;
  /** `mcpSandbox` config: sandbox every stdio server that doesn't opt out. */
  mcpSandbox?: boolean | undefined;
}
