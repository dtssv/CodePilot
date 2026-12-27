// MCP server entries: transport, sandboxing, env passthrough, and
// per-server tool filtering for externally spawned or remote servers.

export interface McpServerConfig {
  /** Transport selector. Defaults to "stdio" when omitted (back-compat). */
  type?: "stdio" | "sse" | "http" | undefined;
  /** Protocol revision preference. `"2026-07-28"` speaks only the stateless
   * revision (no initialize handshake); omitted probes legacy first and falls
   * back to stateless when the server rejects the handshake. */
  protocol?: "2026-07-28" | undefined;
  /** stdio: executable to spawn. */
  command?: string | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
  /** stdio: parent environment variable names passed through on top of the
   * baseline allowlist (mcpChildEnv). */
  envPassthrough?: string[] | undefined;
  /** stdio: `true` inherits the full parent environment (user/managed servers
   * only; ignored for project-sourced servers). Default `false`: only the
   * baseline allowlist plus `envPassthrough` and `env` are passed. */
  inheritEnv?: boolean | undefined;
  /** stdio: run the server inside the OS sandbox (default off, or on for all
   * servers via `mcpSandbox`). The object form opts in and adds writable paths
   * beyond the workspace, temp dirs and package-manager caches; `false` opts
   * out of `mcpSandbox`. No effect when the session sandbox is off. */
  sandbox?: boolean | { writablePaths?: string[] | undefined } | undefined;
  /** sse / http: endpoint URL. */
  url?: string | undefined;
  /** sse / http: extra HTTP headers (e.g. Authorization). */
  headers?: Record<string, string> | undefined;
  /** sse / http: OAuth 2.1 client id. If set (or if the server supports
   * dynamic registration), the client runs the Authorization Code + PKCE
   * flow on a 401 with `WWW-Authenticate: Bearer resource_metadata`. */
  oauthClientId?: string | undefined;
  /** sse / http: OAuth client secret, for confidential clients. Public
   * clients (the default) rely on PKCE alone and leave this unset. */
  oauthClientSecret?: string | undefined;
  /** sse / http: OAuth scopes to request. Defaults to the server-advertised
   * scopes; omitted from the authorization request when none are known. */
  oauthScopes?: string[] | undefined;
  /** sse / http: HTTPS URL of this client's OAuth metadata document, used as
   * `client_id` when the authorization server supports CIMD. */
  oauthClientMetadataUrl?: string | undefined;
  /** When true, keep the entry but do not start the server. */
  disabled?: boolean | undefined;
  /** How this server's tools reach the model. Default `codemode`: tools stay
   * off the provider wire and are reachable through code_mode / the mcp
   * meta-tool discovery paths. `direct` declares tools on the wire like
   * builtins (small, frequently used sets). `hidden` never registers the
   * tools — unreachable by any path. `deferred` is accepted and behaves as
   * `codemode`: discovery rides the same indirect mechanisms. */
  exposure?: "direct" | "codemode" | "deferred" | "hidden" | undefined;
  /** Per-tool overrides of `exposure`. Keys are exact server tool names or
   * patterns where `*` matches any characters; exact names win over patterns,
   * and among patterns the first match wins. */
  toolExposure?: Record<string, "direct" | "codemode" | "deferred" | "hidden"> | undefined;
  /** Per-server wall-clock for tool/resource/prompt calls (ms). Overrides
   * global `mcpToolTimeoutMs` for this server only. */
  timeoutMs?: number | undefined;
}

/** Loop-detection thresholds + exclusions. Every field is optional; an unset
 * field falls back to the built-in constant. See `CodepilotConfig.doomLoop`. */
