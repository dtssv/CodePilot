// The MCP OAuth authorization state machine: discover → register → build the
// authorization URL → capture the loopback callback → exchange/refresh.
// PKCE (S256) cryptography lives here because only the flow uses it.

import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import {
  discoverOAuth,
  registerClient,
  exchangeCodeForToken,
  refreshAccessToken,
  type AuthorizationServerMetadata,
} from "./mcpOAuthAdapters.js";
import { startRedirectListener } from "./mcpOAuthCallback.js";
import {
  isTokenValid,
  loadTokenBundle,
  saveTokenBundle,
  type McpTokenBundle,
} from "./mcpOAuthTokens.js";

/** Handle from `McpOAuthFlow.authorize` for the host to drive the browser
 * flow: open `authorizationUrl`, then `await waitForCallback` for tokens. The
 * flow spins up its own local HTTP listener for the redirect. */
interface McpOAuthHandle {
 /** The URL the user should visit to authorize. */
  authorizationUrl: string;
 /** Resolves when the OAuth provider redirects back with a code and the
 * token exchange completes. Rejects on timeout, state mismatch, or
 * token-endpoint error. */
  waitForCallback(): Promise<McpTokenBundle>;
 /** Cancel the pending authorization (closes the local listener). Safe to
 * call after `waitForCallback` has settled. */
  cancel(): void;
}

/** Host callback to surface the authorization URL (open it / print it / show
 * a waiting UI). The flow handles redirect capture and token exchange. */
export type McpOpenAuthUrl = (
  serverName: string,
  authorizationUrl: string,
) => void | Promise<void>;

/** Configuration for a single server's OAuth, derived from the server's
 * metadata documents. Built internally by `authorize`. */
export interface McpOAuthServerConfig {
 /** The server's display name (config key). */
  serverName: string;
 /** Authorization endpoint URL. */
  authorizationEndpoint: string;
 /** Token endpoint URL. */
  tokenEndpoint: string;
 /** Optional registration endpoint (for DCR). */
  registrationEndpoint?: string;
 /** Optional revocation endpoint. */
  revocationEndpoint?: string;
 /** Client id. If absent and `registrationEndpoint` is set, we register. */
  clientId?: string;
 /** Client secret, if the server issued one (confidential clients). */
  clientSecret?: string;
 /** Scopes to request. Defaults to the server's advertised scopes or
 * "openid profile". */
  scopes?: string[];
 /** RFC 8707 resource indicator (canonical MCP server URI). Sent as
  * `resource` on the authorization request and both token requests. */
  resource?: string;
 /** The redirect URI we advertise. Must match on both legs. We always use
 * a loopback URL. */
  redirectUri: string;
 /** The local port the redirect URI points at. */
  redirectPort: number;
}

// ---------------------------------------------------------------------------
// PKCE helpers
// ---------------------------------------------------------------------------

/** Generate a cryptographically random PKCE code_verifier (43-128 chars,
 * url-safe per RFC 7636 §4.1). We use 32 random bytes → base64url = 43 chars. */
export function generateCodeVerifier(): string {
  return base64url(randomBytes(32));
}

/** Compute the S256 code_challenge for a verifier. */
export function codeChallengeS256(verifier: string): string {
  return base64url(createHash("sha256").update(verifier).digest());
}

/** Base64url-encode a Buffer without padding. */
function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Random hex string for `state` (CSRF token). */
function randomState(): string {
  return randomBytes(16).toString("hex");
}

// ---------------------------------------------------------------------------
// Token persistence
// ---------------------------------------------------------------------------

async function pickRedirectPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1");
    srv.on("listening", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close();
        reject(new Error("could not pick a redirect port"));
      }
    });
    srv.on("error", reject);
  });
}

/** Build the full authorization URL for a PKCE flow. Exported so it can be
 * unit-tested without spinning up listeners. */
export function buildAuthorizationUrl(cfg: McpOAuthServerConfig, opts: {
  codeVerifier: string;
  state: string;
}): string {
  const challenge = codeChallengeS256(opts.codeVerifier);
  const scope = (cfg.scopes && cfg.scopes.length > 0 ? cfg.scopes.join(" ") : "openid profile");
  const u = new URL(cfg.authorizationEndpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", cfg.clientId ?? "");
  u.searchParams.set("redirect_uri", cfg.redirectUri);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", opts.state);
  u.searchParams.set("scope", scope);
 // RFC 8707 / MCP 2025-06-18: bind the grant to this MCP server.
  if (cfg.resource) u.searchParams.set("resource", cfg.resource);
  return u.toString();
}

/** Options for `McpOAuthFlow.authorize`. */
interface AuthorizeOptions {
 /** The server's display name (for logging / persistence). */
  serverName: string;
 /** Authorization-server metadata (from `discoverOAuthMetadata`). */
  metadata: AuthorizationServerMetadata;
 /** Pre-configured client id, if the user supplied one in config. */
  clientId?: string;
 /** Pre-configured client secret, if any. */
  clientSecret?: string;
 /** The host callback that opens / displays the authorization URL. */
  openAuthUrl: McpOpenAuthUrl;
 /** Scopes to request; defaults to metadata.scopes_supported or
 * "openid profile". */
  scopes?: string[];
 /** RFC 8707 resource (from `discoverOAuth`); sent on the authorization and
  * token requests and stored on the returned bundle. */
  resource?: string;
 /** Override the redirect port (for tests). */
  redirectPort?: number;
 /** Override the redirect-listener timeout (for tests). */
  timeoutMs?: number;
}

/** Run a full Authorization Code + PKCE flow. Resolves with the token
 * bundle once the user authorizes and the token exchange completes.
 *
 * This is the entry point the transport layer calls when it gets a 401. */
export async function authorize(opts: AuthorizeOptions): Promise<McpTokenBundle> {
  if (!opts.metadata.authorization_endpoint || !opts.metadata.token_endpoint) {
    throw new Error("authorization server metadata is missing endpoints");
  }
  const port = opts.redirectPort ?? (await pickRedirectPort());
  const redirectUri = `http://127.0.0.1:${port}/callback`;

 // Resolve a client_id: use the configured one, or register dynamically.
  let clientId = opts.clientId;
  let clientSecret = opts.clientSecret;
  if (!clientId && opts.metadata.registration_endpoint) {
    const reg = await registerClient(opts.metadata.registration_endpoint, redirectUri);
    clientId = reg.clientId;
    clientSecret = reg.clientSecret ?? clientSecret;
  }
  if (!clientId) {
    throw new Error(
      `no client_id for ${opts.serverName}: configure one or enable dynamic registration`,
    );
  }

  const codeVerifier = generateCodeVerifier();
  const state = randomState();
  const cfg: McpOAuthServerConfig = {
    serverName: opts.serverName,
    authorizationEndpoint: opts.metadata.authorization_endpoint,
    tokenEndpoint: opts.metadata.token_endpoint,
    registrationEndpoint: opts.metadata.registration_endpoint,
    revocationEndpoint: opts.metadata.revocation_endpoint,
    clientId,
    clientSecret,
    scopes: opts.scopes ?? opts.metadata.scopes_supported,
    resource: opts.resource,
    redirectUri,
    redirectPort: port,
  };
  const authorizationUrl = buildAuthorizationUrl(cfg, { codeVerifier, state });

  const { server, waitForCode } = startRedirectListener(
    port,
    state,
    opts.timeoutMs ?? 5 * 60_000,
  );

 // Tell the host to open the URL. We do this *after* the listener is up so
 // the redirect can't arrive before we're ready.
  try {
    await opts.openAuthUrl(opts.serverName, authorizationUrl);
  } catch {
 // The host callback failing isn't fatal; the user can still paste the
 // URL manually. We continue to wait for the redirect.
  }

  try {
    const { code } = await waitForCode;
    const bundle = await exchangeCodeForToken(cfg.tokenEndpoint, {
      code,
      redirectUri: cfg.redirectUri,
      clientId: cfg.clientId!,
      clientSecret: cfg.clientSecret,
      codeVerifier,
      resource: cfg.resource,
    });
    return {
      ...bundle,
      clientId: cfg.clientId,
      ...(cfg.resource ? { resource: cfg.resource } : {}),
    };
  } finally {
    try {
      server.close();
    } catch {
 /* ignore */
    }
  }
}

/** Convenience: refresh if we have a refresh token and the access token is
 * expired (or about to expire). Returns the (possibly new) bundle, or the
 * original if no refresh was needed/possible. Never throws — on failure
 * returns the original bundle so the caller can let the 401 path run.
 * `clientId` / `resource` fall back to the ones stored on the bundle; the
 * new bundle keeps them, and keeps the old refresh token when the server
 * does not rotate it. */
export async function maybeRefresh(
  bundle: McpTokenBundle,
  metadata: AuthorizationServerMetadata,
  clientId?: string,
  clientSecret?: string,
  resource?: string,
): Promise<McpTokenBundle> {
 // Refresh only if the access token is expired (or about to expire).
  const stillValid =
    bundle.expiresAt === undefined
      ? true
      : bundle.expiresAt > Date.now() + 60_000;
  if (stillValid) return bundle;
  if (!bundle.refreshToken) return bundle;
  const client = clientId ?? bundle.clientId;
  if (!metadata.token_endpoint || !client) return bundle;
  const boundResource = resource ?? bundle.resource;
  try {
    const next = await refreshAccessToken(metadata.token_endpoint, {
      refreshToken: bundle.refreshToken,
      clientId: client,
      clientSecret,
      resource: boundResource,
    });
    return {
      ...next,
      refreshToken: next.refreshToken ?? bundle.refreshToken,
      clientId: client,
      ...(boundResource ? { resource: boundResource } : {}),
    };
  } catch {
    return bundle;
  }
}

/** A no-op `openAuthUrl` for headless/test environments: just prints the URL
 * to stderr so the user can copy-paste it. */
const printAuthUrl: McpOpenAuthUrl = (_server, url) => {
  process.stderr.write(`\n[mcp oauth] Open this URL to authorize:\n${url}\n\n`);
};
