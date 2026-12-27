// OAuth-aware request helper shared by the MCP HTTP and SSE transports. On 401
// it attaches a persisted bearer token; when the server advertises
// `WWW-Authenticate: Bearer resource_metadata=...` it runs the OAuth
// Authorization Code + PKCE flow via `openAuthUrl`, and refreshes expired
// tokens before retrying. The transport supplies `doRequest(opts, body)`
// plus `serverName`/`cwd`/`oauthCfg`.

import {
  authorize,
  discoverOAuth,
  loadTokenBundle,
  maybeRefresh,
  parseResourceMetadataHeader,
  parseWwwAuthenticateParam,
  probeProtectedResourceMetadata,
  saveTokenBundle,
  type AuthorizationServerMetadata,
  type McpOpenAuthUrl,
  type McpTokenBundle,
} from "./mcpOAuth.js";

interface OAuthClientConfig {
  oauthClientId?: string | undefined;
  oauthClientSecret?: string | undefined;
  oauthScopes?: string[] | undefined;
  oauthClientMetadataUrl?: string | undefined;
}

const MAX_AUTH_ATTEMPTS = 3;

export interface RawHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** The cached AS metadata for a server, so we don't re-discover on every
 * 401. Keyed by resource-metadata URL. */
interface CachedMetadata {
  resourceUrl: string;
  metadata: AuthorizationServerMetadata;
  /** RFC 8707 resource resolved for this server (validated against its URL). */
  resource?: string | undefined;
  /** PRM `scopes_supported`, the default scope when config sets none. */
  scopesSupported?: string[] | undefined;
}

/** A single-flight guard so concurrent 401s on the same server don't kick
 * off multiple browser flows. */
interface InFlightAuth {
  promise: Promise<McpTokenBundle | null>;
}

export class OAuthTransportHelper {
  private token: McpTokenBundle | null = null;
  private tokenLoaded = false;
  private cachedMeta: CachedMetadata | null = null;
  private inflight: InFlightAuth | null = null;
  private lastFailure: string | null = null;
  private authAttempts = 0;
  private grantedScopes: string[] = [];

  constructor(
    private readonly serverName: string,
    private readonly cwd: string,
    private readonly oauthCfg: OAuthClientConfig,
    /** Host hook to open the authorization URL. If null, OAuth is disabled
     * and 401s surface as errors. */
    private readonly openAuthUrl: McpOpenAuthUrl | null,
    /** The MCP server URL (config `url`). Default RFC 8707 `resource`, and the
     * value a PRM `resource` must match. Unset → PRM value used unchecked. */
    private readonly serverUrl?: string,
  ) {}

  /** Why the most recent OAuth flow failed (null after a success). Lets the
   * transport fail the pending request with the real cause. */
  get lastError(): string | null {
    return this.lastFailure;
  }

  /** Whether OAuth is potentially enabled (a client id or DCR is available).
   * We can't know about DCR until we fetch metadata, so this is a
   * conservative "maybe". */
  get oauthEnabled(): boolean {
    return this.openAuthUrl !== null;
  }

  /** Lazily load the persisted token. */
  async ensureTokenLoaded(): Promise<void> {
    if (this.tokenLoaded) return;
    this.tokenLoaded = true;
    this.token = await loadTokenBundle(this.cwd, this.serverName);
  }

  /** The current token (or null). Forces a load on first access. */
  async currentToken(): Promise<McpTokenBundle | null> {
    await this.ensureTokenLoaded();
    return this.token;
  }

  /** Attach an Authorization header if we have a valid token. Mutates the
   * headers object in place. */
  async attachAuth(headers: Record<string, string>): Promise<Record<string, string>> {
    await this.ensureTokenLoaded();
    const tok = this.token;
    if (tok) {
      const valid = tok.expiresAt === undefined ? true : tok.expiresAt > Date.now() + 60_000;
      if (valid) {
        headers.Authorization = `${tok.tokenType ?? "Bearer"} ${tok.accessToken}`;
      } else if (tok.refreshToken && this.cachedMeta?.metadata) {
        // Try a refresh before giving up.
        const refreshed = await maybeRefresh(
          tok,
          this.cachedMeta.metadata,
          this.oauthCfg.oauthClientId ?? tok.clientId,
          this.oauthCfg.oauthClientSecret ?? tok.clientSecret,
          this.cachedMeta.resource,
        );
        if (refreshed !== tok) {
          this.token = refreshed;
          await saveTokenBundle(this.cwd, this.serverName, refreshed);
          headers.Authorization = `${refreshed.tokenType ?? "Bearer"} ${refreshed.accessToken}`;
        }
      }
    }
    return headers;
  }

  /** Handle a 401/403 response: discover metadata, run the OAuth flow (if a
   * host hook is installed), persist the token, and return the new bundle.
   * A missing `resource_metadata` WWW-Authenticate parameter falls back to
   * RFC 9728 well-known PRM URLs. Single-flighted: concurrent callers share
   * one flow. */
  async handle401(res: RawHttpResponse): Promise<McpTokenBundle | null> {
    return this.handleAuthChallenge(res);
  }

  async handleAuthChallenge(res: RawHttpResponse): Promise<McpTokenBundle | null> {
    if (!this.openAuthUrl) return null;
    if (this.authAttempts >= MAX_AUTH_ATTEMPTS) {
      this.lastFailure = `OAuth retry limit (${MAX_AUTH_ATTEMPTS}) reached`;
      return null;
    }
    const wwwAuth = headerString(res.headers, "www-authenticate");
    let resourceUrl = parseResourceMetadataHeader(wwwAuth);
    if (!resourceUrl) {
      if (!this.serverUrl) {
        this.lastFailure = "401 without a WWW-Authenticate resource_metadata URL";
        return null;
      }
      try {
        resourceUrl = await probeProtectedResourceMetadata(this.serverUrl);
      } catch (e) {
        this.lastFailure = (e as Error).message;
        return null;
      }
    }
    const challengeScope = parseWwwAuthenticateParam(wwwAuth, "scope");

    // Single-flight: if a flow is already running, await it.
    if (this.inflight) {
      return this.inflight.promise;
    }
    const promise = this.runOAuthFlow(resourceUrl, challengeScope);
    this.inflight = { promise };
    try {
      return await promise;
    } finally {
      this.inflight = null;
    }
  }

  private requestedScopes(challengeScope: string | null, prmScopes?: string[]): string[] | undefined {
    if (this.oauthCfg.oauthScopes && this.oauthCfg.oauthScopes.length > 0) {
      return this.oauthCfg.oauthScopes;
    }
    const challenged = challengeScope ? challengeScope.split(/\s+/).filter(Boolean) : [];
    const union = [...this.grantedScopes];
    for (const scope of challenged) {
      if (!union.includes(scope)) union.push(scope);
    }
    if (union.length > 0) return union;
    if (prmScopes && prmScopes.length > 0) return prmScopes;
    return undefined;
  }

  private async runOAuthFlow(resourceUrl: string, challengeScope: string | null): Promise<McpTokenBundle | null> {
    try {
      this.authAttempts += 1;
      // Always re-read PRM so an authorization-server migration is observed.
      const found = await discoverOAuth(resourceUrl, this.serverUrl);
      const cached: CachedMetadata = {
        resourceUrl,
        metadata: found.metadata,
        resource: found.resource,
        scopesSupported: found.scopesSupported,
      };
      this.cachedMeta = cached;
      const issuer = found.metadata.issuer;
      const reused = this.token && issuer && this.token.issuer && this.token.issuer !== issuer ? null : this.token;
      if (!reused) this.token = null;
      const bundle = await authorize({
        serverName: this.serverName,
        metadata: cached.metadata,
        clientId: this.oauthCfg.oauthClientId ?? reused?.clientId,
        clientSecret: this.oauthCfg.oauthClientSecret ?? reused?.clientSecret,
        clientMetadataUrl: this.oauthCfg.oauthClientMetadataUrl,
        scopes: this.requestedScopes(challengeScope, cached.scopesSupported ?? cached.metadata.scopes_supported),
        resource: cached.resource,
        openAuthUrl: this.openAuthUrl!,
      });
      this.token = bundle;
      this.tokenLoaded = true;
      this.lastFailure = null;
      if (bundle.scope) this.grantedScopes = bundle.scope.split(/\s+/).filter(Boolean);
      else if (challengeScope) this.grantedScopes = challengeScope.split(/\s+/).filter(Boolean);
      await saveTokenBundle(this.cwd, this.serverName, bundle);
      return bundle;
    } catch (e) {
      this.lastFailure = (e as Error).message;
      process.stderr.write(`[mcp:${this.serverName}] OAuth failed: ${(e as Error).message}\n`);
      return null;
    }
  }
}

/** Extract a single header value (last if repeated), case-insensitive. */
export function headerString(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      if (Array.isArray(v)) return v[v.length - 1] ?? null;
      return v ?? null;
    }
  }
  return null;
}
