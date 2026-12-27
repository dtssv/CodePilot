// The MCP OAuth authorization state machine: discover → register → build the
// authorization URL → capture the loopback callback → exchange/refresh.
// PKCE (S256) cryptography lives here because only the flow uses it.

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import {
  registerClient,
  exchangeCodeForToken,
  refreshAccessToken,
  selectRegistrationAuthMethod,
  selectTokenEndpointAuthMethod,
  type AuthorizationServerMetadata,
  type TokenEndpointAuthMethod,
} from "./mcpOAuthAdapters.js";
import { startRedirectListener } from "./mcpOAuthCallback.js";
import { type McpTokenBundle } from "./mcpOAuthTokens.js";

/** Handle from `McpOAuthFlow.authorize` for the host to drive the browser
 * flow: open `authorizationUrl`, then `await waitForCallback` for tokens. The
 * flow spins up its own local HTTP listener for the redirect. */

/** Host callback to surface the authorization URL (open it / print it / show
 * a waiting UI). The flow handles redirect capture and token exchange. */
export type McpOpenAuthUrl = (serverName: string, authorizationUrl: string) => void | Promise<void>;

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
  registrationEndpoint?: string | undefined;
  /** Optional revocation endpoint. */
  revocationEndpoint?: string | undefined;
  /** Client id. If absent and `registrationEndpoint` is set, we register. */
  clientId?: string | undefined;
  /** Client secret, if the server issued one (confidential clients). */
  clientSecret?: string | undefined;
  /** Scopes to request. Omitted from the authorization request when empty. */
  scopes?: string[] | undefined;
  /** RFC 8707 resource indicator (canonical MCP server URI). Sent as
   * `resource` on the authorization request and both token requests. */
  resource?: string | undefined;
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
export function buildAuthorizationUrl(
  cfg: McpOAuthServerConfig,
  opts: {
    codeVerifier: string;
    state: string;
  },
): string {
  const challenge = codeChallengeS256(opts.codeVerifier);
  const u = new URL(cfg.authorizationEndpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", cfg.clientId ?? "");
  u.searchParams.set("redirect_uri", cfg.redirectUri);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", opts.state);
  if (cfg.scopes && cfg.scopes.length > 0) u.searchParams.set("scope", cfg.scopes.join(" "));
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
  clientId?: string | undefined;
  /** Pre-configured client secret, if any. */
  clientSecret?: string | undefined;
  /** The host callback that opens / displays the authorization URL. */
  openAuthUrl: McpOpenAuthUrl;
  /** Scopes to request. When omitted, uses PRM/AS scopes_supported; when
   * those are also absent the authorization request carries no scope. */
  scopes?: string[] | undefined;
  /** HTTPS URL of this client's metadata document (CIMD). Used as client_id
   * when the authorization server advertises support. */
  clientMetadataUrl?: string | undefined;
  /** RFC 8707 resource (from `discoverOAuth`); sent on the authorization and
   * token requests and stored on the returned bundle. */
  resource?: string | undefined;
  /** Override the redirect port (for tests). */
  redirectPort?: number | undefined;
  /** Override the redirect-listener timeout (for tests). */
  timeoutMs?: number | undefined;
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

  // Resolve a client_id: configured id, CIMD URL, or dynamic registration.
  let clientId = opts.clientId;
  let clientSecret = opts.clientSecret;
  let registrationAuth = selectRegistrationAuthMethod(opts.metadata.token_endpoint_auth_methods_supported);
  if (!clientId && opts.metadata.client_id_metadata_document_supported && opts.clientMetadataUrl) {
    clientId = opts.clientMetadataUrl;
  }
  if (!clientId && opts.metadata.registration_endpoint) {
    const reg = await registerClient(opts.metadata.registration_endpoint, redirectUri, registrationAuth);
    clientId = reg.clientId;
    clientSecret = reg.clientSecret ?? clientSecret;
    if (
      reg.tokenEndpointAuthMethod === "client_secret_basic" ||
      reg.tokenEndpointAuthMethod === "client_secret_post" ||
      reg.tokenEndpointAuthMethod === "none"
    ) {
      registrationAuth = reg.tokenEndpointAuthMethod;
    }
  }
  if (!clientId) {
    throw new Error(`no client_id for ${opts.serverName}: configure one or enable dynamic registration`);
  }
  const tokenAuth: TokenEndpointAuthMethod = selectTokenEndpointAuthMethod(
    opts.metadata.token_endpoint_auth_methods_supported ?? [registrationAuth],
    Boolean(clientSecret),
  );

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
    scopes: resolveRequestedScopes(opts),
    resource: opts.resource,
    redirectUri,
    redirectPort: port,
  };
  const authorizationUrl = buildAuthorizationUrl(cfg, { codeVerifier, state });

  const { server, waitForCode } = startRedirectListener(port, state, opts.timeoutMs ?? 5 * 60_000);

  // Tell the host to open the URL. We do this *after* the listener is up so
  // the redirect can't arrive before we're ready.
  try {
    await opts.openAuthUrl(opts.serverName, authorizationUrl);
  } catch {
    // The host callback failing isn't fatal; the user can still paste the
    // URL manually. We continue to wait for the redirect.
  }

  try {
    const { code, iss } = await waitForCode;
    assertAuthorizationIssuer(opts.metadata, iss);
    const bundle = await exchangeCodeForToken(cfg.tokenEndpoint, {
      code,
      redirectUri: cfg.redirectUri,
      clientId: cfg.clientId!,
      clientSecret: cfg.clientSecret,
      codeVerifier,
      resource: cfg.resource,
      tokenEndpointAuthMethod: tokenAuth,
    });
    return {
      ...bundle,
      clientId: cfg.clientId,
      ...(cfg.clientSecret ? { clientSecret: cfg.clientSecret } : {}),
      tokenEndpoint: cfg.tokenEndpoint,
      tokenEndpointAuthMethod: tokenAuth,
      ...(opts.metadata.issuer ? { issuer: opts.metadata.issuer } : {}),
      ...(cfg.resource ? { resource: cfg.resource } : {}),
      ...(cfg.revocationEndpoint ? { revocationEndpoint: cfg.revocationEndpoint } : {}),
    };
  } finally {
    try {
      server.close();
    } catch {
      /* ignore */
    }
  }
}

const refreshInflight = new Map<string, Promise<McpTokenBundle>>();

/** Convenience: refresh if we have a refresh token and the access token is
 * expired (or about to expire). Returns the (possibly new) bundle, or the
 * original if no refresh was needed/possible. Never throws — on failure
 * returns the original bundle so the caller can let the 401 path run.
 * `clientId` / `resource` fall back to the ones stored on the bundle; the
 * new bundle keeps them, and keeps the old refresh token when the server
 * does not rotate it. Concurrent callers share one in-flight refresh. */
export async function maybeRefresh(
  bundle: McpTokenBundle,
  metadata: AuthorizationServerMetadata,
  clientId?: string,
  clientSecret?: string,
  resource?: string,
): Promise<McpTokenBundle> {
  // Refresh only if the access token is expired (or about to expire).
  const stillValid = bundle.expiresAt === undefined ? true : bundle.expiresAt > Date.now() + 60_000;
  if (stillValid) return bundle;
  if (!bundle.refreshToken) return bundle;
  const client = clientId ?? bundle.clientId;
  if (!metadata.token_endpoint || !client) return bundle;
  const tokenEndpoint = metadata.token_endpoint;
  const boundResource = resource ?? bundle.resource;
  const key = `${bundle.refreshToken}\0${tokenEndpoint}`;
  const existing = refreshInflight.get(key);
  if (existing) return existing;
  const pending = (async () => {
    try {
      const secret = clientSecret ?? bundle.clientSecret;
      const next = await refreshAccessToken(tokenEndpoint, {
        refreshToken: bundle.refreshToken!,
        clientId: client,
        clientSecret: secret,
        resource: boundResource,
        tokenEndpointAuthMethod: bundle.tokenEndpointAuthMethod,
      });
      return {
        ...next,
        refreshToken: next.refreshToken ?? bundle.refreshToken,
        clientId: client,
        ...(secret ? { clientSecret: secret } : {}),
        ...(bundle.tokenEndpointAuthMethod ? { tokenEndpointAuthMethod: bundle.tokenEndpointAuthMethod } : {}),
        ...(bundle.issuer ? { issuer: bundle.issuer } : {}),
        ...(boundResource ? { resource: boundResource } : {}),
        tokenEndpoint,
        ...(metadata.revocation_endpoint
          ? { revocationEndpoint: metadata.revocation_endpoint }
          : bundle.revocationEndpoint
            ? { revocationEndpoint: bundle.revocationEndpoint }
            : {}),
      };
    } catch {
      return bundle;
    } finally {
      refreshInflight.delete(key);
    }
  })();
  refreshInflight.set(key, pending);
  return pending;
}

function resolveRequestedScopes(opts: AuthorizeOptions): string[] | undefined {
  const base = opts.scopes ?? opts.metadata.scopes_supported;
  const supported = opts.metadata.scopes_supported;
  if (!base || base.length === 0) {
    if (supported?.includes("offline_access")) return ["offline_access"];
    return undefined;
  }
  const scopes = [...base];
  if (supported?.includes("offline_access") && !scopes.includes("offline_access")) {
    scopes.push("offline_access");
  }
  return scopes;
}

/** RFC 9207: `iss` on the authorization response is compared as an exact string. */
export function assertAuthorizationIssuer(metadata: AuthorizationServerMetadata, iss: string | undefined): void {
  const expected = metadata.issuer;
  if (metadata.authorization_response_iss_parameter_supported) {
    if (!iss) throw new Error("authorization response missing required iss parameter");
    if (!expected || iss !== expected) {
      throw new Error(`authorization response iss mismatch: expected ${expected ?? "(none)"}, got ${iss}`);
    }
    return;
  }
  if (iss !== undefined) {
    if (!expected || iss !== expected) {
      throw new Error(`authorization response iss mismatch: expected ${expected ?? "(none)"}, got ${iss}`);
    }
  }
}
