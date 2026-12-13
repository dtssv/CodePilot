// OAuth-aware request helper shared by the MCP HTTP and SSE transports. On 401
// it attaches a persisted bearer token; when the server advertises
// `WWW-Authenticate: Bearer resource_metadata=...` it runs the OAuth
// Authorization Code + PKCE flow via `openAuthUrl`, and refreshes expired
// tokens before retrying. The transport supplies `doRequest(opts, body)`
// plus `serverName`/`cwd`/`oauthCfg`.


import { URL } from "node:url";
import type { McpServerConfig } from "@codepilot/contracts/config.js";
import {
  authorize,
  discoverOAuth,
  loadTokenBundle,
  maybeRefresh,
  parseResourceMetadataHeader,
  saveTokenBundle,
  type AuthorizationServerMetadata,
  type McpOAuthServerConfig,
  type McpOpenAuthUrl,
  type McpTokenBundle,
} from "./mcpOAuth.js";

interface OAuthClientConfig {
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthScopes?: string[];
}

export interface RawHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface DoRequestFn {
  (
    method: string,
    target: URL,
    headers: Record<string, string>,
    body: Buffer | string | null,
  ): Promise<RawHttpResponse>;
}

/** The cached AS metadata for a server, so we don't re-discover on every
 * 401. Keyed by resource-metadata URL. */
interface CachedMetadata {
  resourceUrl: string;
  metadata: AuthorizationServerMetadata;
 /** RFC 8707 resource resolved for this server (validated against its URL). */
  resource?: string;
 /** PRM `scopes_supported`, the default scope when config sets none. */
  scopesSupported?: string[];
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
      const valid =
        tok.expiresAt === undefined ? true : tok.expiresAt > Date.now() + 60_000;
      if (valid) {
        headers["Authorization"] = `${tok.tokenType ?? "Bearer"} ${tok.accessToken}`;
      } else if (tok.refreshToken && this.cachedMeta?.metadata) {
 // Try a refresh before giving up.
        const refreshed = await maybeRefresh(
          tok,
          this.cachedMeta.metadata,
          this.oauthCfg.oauthClientId,
          this.oauthCfg.oauthClientSecret,
          this.cachedMeta.resource,
        );
        if (refreshed !== tok) {
          this.token = refreshed;
          await saveTokenBundle(this.cwd, this.serverName, refreshed);
          headers["Authorization"] = `${refreshed.tokenType ?? "Bearer"} ${refreshed.accessToken}`;
        }
      }
    }
    return headers;
  }

 /** Handle a 401 response: discover metadata, run the OAuth flow (if a
 * host hook is installed), persist the token, and return the new bundle.
 * Returns null if OAuth is disabled or the server didn't send a
 * resource_metadata header. Single-flighted: concurrent callers share one
 * flow. */
  async handle401(res: RawHttpResponse): Promise<McpTokenBundle | null> {
    if (!this.openAuthUrl) return null;
    const wwwAuth = headerString(res.headers, "www-authenticate");
    const resourceUrl = parseResourceMetadataHeader(wwwAuth);
    if (!resourceUrl) {
      this.lastFailure = "401 without a WWW-Authenticate resource_metadata URL";
      return null;
    }

 // Single-flight: if a flow is already running, await it.
    if (this.inflight) {
      return this.inflight.promise;
    }
    const promise = this.runOAuthFlow(resourceUrl);
    this.inflight = { promise };
    try {
      return await promise;
    } finally {
      this.inflight = null;
    }
  }

  private async runOAuthFlow(resourceUrl: string): Promise<McpTokenBundle | null> {
    try {
 // Reuse cached metadata if the resource URL matches.
      let cached = this.cachedMeta?.resourceUrl === resourceUrl ? this.cachedMeta : null;
      if (!cached) {
 // Throws on a PRM `resource` that names another server — we must not
 // mint (or send) a token for a resource we did not ask for.
        const found = await discoverOAuth(resourceUrl, this.serverUrl);
        cached = {
          resourceUrl,
          metadata: found.metadata,
          resource: found.resource,
          scopesSupported: found.scopesSupported,
        };
        this.cachedMeta = cached;
      }
      const bundle = await authorize({
        serverName: this.serverName,
        metadata: cached.metadata,
        clientId: this.oauthCfg.oauthClientId,
        clientSecret: this.oauthCfg.oauthClientSecret,
        scopes: this.oauthCfg.oauthScopes ?? cached.scopesSupported,
        resource: cached.resource,
        openAuthUrl: this.openAuthUrl!,
      });
      this.token = bundle;
      this.tokenLoaded = true;
      this.lastFailure = null;
      await saveTokenBundle(this.cwd, this.serverName, bundle);
      return bundle;
    } catch (e) {
      this.lastFailure = (e as Error).message;
      process.stderr.write(
        `[mcp:${this.serverName}] OAuth failed: ${(e as Error).message}\n`,
      );
      return null;
    }
  }
}

/** Extract a single header value (last if repeated), case-insensitive. */
export function headerString(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      if (Array.isArray(v)) return v[v.length - 1] ?? null;
      return v ?? null;
    }
  }
  return null;
}


