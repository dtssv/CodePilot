// MCP server entries: transport, sandboxing, env passthrough, and
// per-server tool filtering for externally spawned or remote servers.

export interface McpServerConfig {
/** Transport selector. Defaults to "stdio" when omitted (back-compat). */
  type?: "stdio" | "sse" | "http";
 /** Protocol revision preference. `"2026-07-28"` speaks only the stateless
  * revision (no initialize handshake); omitted probes legacy first and falls
  * back to stateless when the server rejects the handshake. */
  protocol?: "2026-07-28";
 /** stdio: executable to spawn. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
 /** stdio: parent environment variable names passed through on top of the
  * baseline allowlist (mcpChildEnv). */
  envPassthrough?: string[];
 /** stdio: `true` inherits the full parent environment (user/managed servers
  * only; ignored for project-sourced servers). Default `false`: only the
  * baseline allowlist plus `envPassthrough` and `env` are passed. */
  inheritEnv?: boolean;
 /** stdio: run the server inside the OS sandbox (default off, or on for all
  * servers via `mcpSandbox`). The object form opts in and adds writable paths
  * beyond the workspace, temp dirs and package-manager caches; `false` opts
  * out of `mcpSandbox`. No effect when the session sandbox is off. */
  sandbox?: boolean | { writablePaths?: string[] };
 /** sse / http: endpoint URL. */
  url?: string;
 /** sse / http: extra HTTP headers (e.g. Authorization). */
  headers?: Record<string, string>;
 /** sse / http: OAuth 2.1 client id. If set (or if the server supports
 * dynamic registration), the client runs the Authorization Code + PKCE
 * flow on a 401 with `WWW-Authenticate: Bearer resource_metadata`. */
  oauthClientId?: string;
 /** sse / http: OAuth client secret, for confidential clients. Public
 * clients (the default) rely on PKCE alone and leave this unset. */
  oauthClientSecret?: string;
 /** sse / http: OAuth scopes to request. Defaults to the server-advertised
 * scopes or "openid profile". */
  oauthScopes?: string[];
  /** When true, keep the entry but do not start the server. */
  disabled?: boolean;
 /** How this server's tools reach the model. Default `codemode`: tools stay
  * off the provider wire and are reachable through code_mode / the mcp
  * meta-tool discovery paths. `direct` declares tools on the wire like
  * builtins (small, frequently used sets). `hidden` never registers the
  * tools — unreachable by any path. `deferred` is accepted and behaves as
  * `codemode`: discovery rides the same indirect mechanisms. */
  exposure?: "direct" | "codemode" | "deferred" | "hidden";
 /** Per-tool overrides of `exposure`. Keys are exact server tool names or
  * patterns where `*` matches any characters; exact names win over patterns,
  * and among patterns the first match wins. */
  toolExposure?: Record<string, "direct" | "codemode" | "deferred" | "hidden">;
  /** Per-server wall-clock for tool/resource/prompt calls (ms). Overrides
   * global `mcpToolTimeoutMs` for this server only. */
  timeoutMs?: number;
}



/** Loop-detection thresholds + exclusions. Every field is optional; an unset
 * field falls back to the built-in constant. See `CodepilotConfig.doomLoop`. */
