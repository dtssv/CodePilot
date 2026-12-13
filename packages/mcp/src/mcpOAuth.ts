// MCP OAuth 2.1 client (Authorization Code + PKCE, S256).
// On 401: resolve Protected Resource Metadata (RFC 9728) → Authorization
// Server Metadata (RFC 8414), optionally DCR a client, then code exchange via
// a 127.0.0.1 callback. Tokens persist (0600) and refresh via `refresh_token`.
// Never log token values. Split by concept: mcpOAuthTokens (persistence),
// mcpOAuthAdapters (HTTP adapters), mcpOAuthCallback (redirect listener),
// mcpOAuthFlow (state machine). This facade keeps imports stable.

export * from "./mcpOAuthTokens.js";
export * from "./mcpOAuthAdapters.js";
export * from "./mcpOAuthCallback.js";
export * from "./mcpOAuthFlow.js";
