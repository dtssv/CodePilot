// MCP OAuth HTTP adapters: everything that speaks to the authorization
// server — protected-resource/authorization-server metadata discovery
// (RFC 9728/8414), dynamic client registration, and the token endpoint
// protocol (code exchange, refresh, revocation). No flow orchestration here.

import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from "node:https";
import { URL } from "node:url";
import type { McpTokenBundle } from "./mcpOAuthTokens.js";

interface ProtectedResourceMetadata {
  authorization_servers?: string[] | undefined;
  /** The protected resource's identifier; must name the server we talk to. */
  resource?: string | undefined;
  /** Scopes the resource understands; preferred default for `scope`. */
  scopes_supported?: string[] | undefined;
}

/** Result of PRM → AS discovery for one MCP server. */
interface DiscoveredOAuth {
  metadata: AuthorizationServerMetadata;
  /** RFC 8707 `resource` to send (validated against the server URL when one
   * was given). Undefined only when neither PRM nor caller supplied one. */
  resource?: string | undefined;
  /** PRM `scopes_supported`, if advertised. */
  scopesSupported?: string[] | undefined;
}

/** Canonical MCP resource URI (MCP 2025-06-18 "Resource Indicators", RFC 8707
 * §2): absolute URL, lowercase scheme/host (WHATWG URL does that), no fragment,
 * no trailing slash. Throws on a non-URL. */
export function canonicalResourceUri(url: string): string {
  const u = new URL(url);
  u.hash = "";
  const href = u.href;
  return href.endsWith("/") ? href.slice(0, -1) : href;
}

/**
 * The `resource` to request for `serverUrl`. A PRM `resource` must name this
 * server — same origin, and its path equal to or a parent of the server path
 * (the MCP SDK `checkResourceAllowed` rule) — otherwise throw instead of
 * minting a token for some other resource. Without a PRM value the server
 * URL itself is the resource.
 */
export function resolveOAuthResource(serverUrl: string, prmResource?: string): string {
  const server = canonicalResourceUri(serverUrl);
  if (prmResource === undefined || prmResource === "") return server;
  let prm: string;
  try {
    prm = canonicalResourceUri(prmResource);
  } catch {
    throw new Error(`PRM resource ${JSON.stringify(prmResource)} is not a valid URL`);
  }
  const s = new URL(server);
  const p = new URL(prm);
  const prefix = p.pathname.endsWith("/") ? p.pathname : `${p.pathname}/`;
  const pathOk = s.pathname === p.pathname || s.pathname.startsWith(prefix);
  if (s.origin !== p.origin || !pathOk) {
    throw new Error(`PRM resource mismatch: expected ${server}, got ${prmResource}`);
  }
  return prm;
}

/** Authorization Server Metadata (RFC 8414), the subset we use. */
export interface AuthorizationServerMetadata {
  issuer?: string | undefined;
  authorization_endpoint?: string | undefined;
  token_endpoint?: string | undefined;
  registration_endpoint?: string | undefined;
  revocation_endpoint?: string | undefined;
  scopes_supported?: string[] | undefined;
  code_challenge_methods_supported?: string[] | undefined;
  /** MCP servers may advertise a `refresh_token` grant. */
  grant_types_supported?: string[] | undefined;
  token_endpoint_auth_methods_supported?: string[] | undefined;
  client_id_metadata_document_supported?: boolean | undefined;
  authorization_response_iss_parameter_supported?: boolean | undefined;
}

export type TokenEndpointAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

/** Fetch JSON from a URL with a small timeout. Throws on non-2xx. */
async function fetchJson<T>(url: string, headers?: Record<string, string>): Promise<T> {
  const u = new URL(url);
  const isHttps = u.protocol === "https:";
  const opts: RequestOptions | HttpsRequestOptions = {
    method: "GET",
    hostname: u.hostname,
    port: u.port || (isHttps ? 443 : 80),
    path: u.pathname + u.search,
    headers: {
      Accept: "application/json, application/json;charset=UTF-8",
      ...(headers ?? {}),
    },
  };
  return new Promise<T>((resolve, reject) => {
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const req = reqFn(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf-8");
        if ((res.statusCode ?? 0) >= 400) {
          reject(new Error(`metadata fetch ${url} → ${res.statusCode}: ${text.slice(0, 200)}`));
          return;
        }
        try {
          resolve(JSON.parse(text) as T);
        } catch (e) {
          reject(new Error(`metadata fetch ${url}: invalid JSON (${(e as Error).message})`));
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(10_000, () => {
      req.destroy(new Error(`metadata fetch ${url} timed out`));
    });
    req.end();
  });
}

/** Parse a quoted or unquoted WWW-Authenticate auth-param. */
export function parseWwwAuthenticateParam(wwwAuthenticate: string | undefined | null, name: string): string | null {
  if (!wwwAuthenticate) return null;
  const re = new RegExp(`${name}\\s*=\\s*"([^"]*)"|${name}\\s*=\\s*"?(?!")([^\\s,]+)"?`, "i");
  const m = re.exec(wwwAuthenticate);
  if (!m) return null;
  return (m[1] ?? m[2] ?? "").trim() || null;
}

/** Parse a `WWW-Authenticate: Bearer resource_metadata="..."` header value
 * and return the resource-metadata URL, or null if absent. The header
 * looks like:
 * Bearer resource_metadata="https://host/.well-known/oauth-protected-resource"
 * (per MCP 2025-03-26 / draft-ietf-oauth-resource-metadata). */
export function parseResourceMetadataHeader(wwwAuthenticate: string | undefined | null): string | null {
  if (!wwwAuthenticate) return null;
  // Case-insensitive scheme check.
  if (!/^\s*bearer\b/i.test(wwwAuthenticate)) return null;
  return parseWwwAuthenticateParam(wwwAuthenticate, "resource_metadata");
}

/** RFC 9728 well-known PRM URLs for an MCP server, path-aware first. */
export function protectedResourceMetadataUrls(serverUrl: string): string[] {
  const u = new URL(serverUrl);
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
  const urls: string[] = [];
  if (path) urls.push(`${u.origin}/.well-known/oauth-protected-resource${path}`);
  urls.push(`${u.origin}/.well-known/oauth-protected-resource`);
  return urls;
}

/** RFC 8414 / OIDC discovery URLs for an authorization-server issuer. */
export function authorizationServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
  if (!path) {
    return [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`];
  }
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${u.origin}${path}/.well-known/openid-configuration`,
  ];
}

function looksLikeMetadataDocument(url: string): boolean {
  try {
    const path = new URL(url).pathname;
    return path.includes("/.well-known/") || path.endsWith(".json");
  } catch {
    return false;
  }
}

async function fetchAsMetadata(issuer: string): Promise<AuthorizationServerMetadata> {
  const candidates = looksLikeMetadataDocument(issuer) ? [issuer, ...authorizationServerMetadataUrls(issuer)] : authorizationServerMetadataUrls(issuer);
  let lastError: Error | null = null;
  for (const url of candidates) {
    try {
      const meta = await fetchJson<AuthorizationServerMetadata>(url);
      if (!meta.authorization_endpoint || !meta.token_endpoint) continue;
      if (!looksLikeMetadataDocument(issuer) && typeof meta.issuer === "string" && meta.issuer !== issuer) {
        throw new Error(`authorization server metadata issuer mismatch: expected ${issuer}, got ${meta.issuer}`);
      }
      return meta;
    } catch (e) {
      const err = e as Error;
      if (err.message.includes("issuer mismatch")) throw err;
      lastError = err;
    }
  }
  throw lastError ?? new Error(`authorization server metadata not found for ${issuer}`);
}

/** Probe well-known PRM locations and return the first URL that yields JSON. */
export async function probeProtectedResourceMetadata(serverUrl: string): Promise<string> {
  let lastError: Error | null = null;
  for (const url of protectedResourceMetadataUrls(serverUrl)) {
    try {
      await fetchJson<ProtectedResourceMetadata>(url);
      return url;
    } catch (e) {
      lastError = e as Error;
    }
  }
  throw lastError ?? new Error(`protected resource metadata not found for ${serverUrl}`);
}

export function selectTokenEndpointAuthMethod(supported: string[] | undefined, hasSecret: boolean): TokenEndpointAuthMethod {
  const list = supported && supported.length > 0 ? supported : ["none"];
  if (!hasSecret) return "none";
  if (list.includes("client_secret_basic")) return "client_secret_basic";
  if (list.includes("client_secret_post")) return "client_secret_post";
  return "none";
}

export function selectRegistrationAuthMethod(supported: string[] | undefined): TokenEndpointAuthMethod {
  const list = supported && supported.length > 0 ? supported : ["none"];
  if (list.includes("none")) return "none";
  if (list.includes("client_secret_basic")) return "client_secret_basic";
  if (list.includes("client_secret_post")) return "client_secret_post";
  return "none";
}

/** Discover the OAuth endpoints for a server, given the
 * `WWW-Authenticate: Bearer resource_metadata="..."` URL. Returns the
 * authorization-server metadata (we pick the first authorization server
 * listed). Throws if discovery fails. */
export async function discoverOAuthMetadata(resourceMetadataUrl: string): Promise<AuthorizationServerMetadata> {
  return (await discoverOAuth(resourceMetadataUrl)).metadata;
}

/** Like {@link discoverOAuthMetadata}, plus the RFC 8707 `resource` and the
 * PRM scopes. With `serverUrl`, a PRM `resource` naming a different server is
 * an error ({@link resolveOAuthResource}); the resource defaults to the server
 * URL when the PRM has none. */
export async function discoverOAuth(resourceMetadataUrl: string, serverUrl?: string): Promise<DiscoveredOAuth> {
  // 1. Fetch the protected-resource metadata.
  const rm = await fetchJson<ProtectedResourceMetadata>(resourceMetadataUrl);
  const prmResource = typeof rm.resource === "string" ? rm.resource : undefined;
  const resource = serverUrl ? resolveOAuthResource(serverUrl, prmResource) : prmResource;
  const scopesSupported = Array.isArray(rm.scopes_supported) && rm.scopes_supported.length > 0 ? rm.scopes_supported : undefined;
  const authServers = rm.authorization_servers ?? [];
  if (authServers.length === 0) {
    // Some servers embed the endpoints directly in the resource metadata
    // (non-standard but seen in the wild). Treat the resource metadata doc
    // itself as the AS metadata if it has an authorization_endpoint.
    const asIf = rm as unknown as AuthorizationServerMetadata;
    if (asIf.authorization_endpoint && asIf.token_endpoint) {
      return { metadata: asIf, resource, scopesSupported };
    }
    throw new Error(`resource metadata at ${resourceMetadataUrl} lists no authorization_servers and has no endpoints`);
  }
  // 2. Discover the first authorization server's metadata (RFC 8414 / OIDC).
  const as = await fetchAsMetadata(authServers[0]!);
  return { metadata: as, resource, scopesSupported };
}

// ---------------------------------------------------------------------------
// Dynamic Client Registration (optional)
// ---------------------------------------------------------------------------

/** Register a public client dynamically (RFC 7591). Returns the issued
 * `client_id`. We send the minimum metadata the spec requires. */
export async function registerClient(
  registrationEndpoint: string,
  redirectUri: string,
  tokenEndpointAuthMethod: TokenEndpointAuthMethod = "none",
): Promise<{
  clientId: string;
  clientSecret?: string | undefined;
  tokenEndpointAuthMethod?: string | undefined;
}> {
  const body = JSON.stringify({
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: tokenEndpointAuthMethod,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    client_name: "CodePilot",
    application_type: "native",
  });
  const u = new URL(registrationEndpoint);
  const isHttps = u.protocol === "https:";
  const opts: RequestOptions | HttpsRequestOptions = {
    method: "POST",
    hostname: u.hostname,
    port: u.port || (isHttps ? 443 : 80),
    path: u.pathname + u.search,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "Content-Length": Buffer.byteLength(body),
    },
  };
  return new Promise((resolve, reject) => {
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const req = reqFn(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf-8");
        if ((res.statusCode ?? 0) >= 400) {
          reject(new Error(`DCR ${registrationEndpoint} → ${res.statusCode}: ${text.slice(0, 200)}`));
          return;
        }
        try {
          const parsed = JSON.parse(text) as {
            client_id?: string | undefined;
            client_secret?: string | undefined;
            token_endpoint_auth_method?: string | undefined;
          };
          if (!parsed.client_id) {
            reject(new Error(`DCR response missing client_id: ${text.slice(0, 200)}`));
            return;
          }
          resolve({
            clientId: parsed.client_id,
            clientSecret: parsed.client_secret,
            tokenEndpointAuthMethod: parsed.token_endpoint_auth_method,
          });
        } catch (e) {
          reject(new Error(`DCR invalid JSON: ${(e as Error).message}`));
        }
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Local redirect listener
// ---------------------------------------------------------------------------

/** A tiny HTTP server bound to 127.0.0.1 that waits for the OAuth redirect.
 * Resolves with the `code` and `state` from the query string, then closes.
 * Rejects on timeout. We render a minimal HTML page so the user sees
 * something meaningful in their browser after authorizing. */

export async function exchangeCodeForToken(
  tokenEndpoint: string,
  params: {
    code: string;
    redirectUri: string;
    clientId: string;
    clientSecret?: string | undefined;
    codeVerifier: string;
    /** RFC 8707 resource; must equal the one on the authorization request. */
    resource?: string | undefined;
    tokenEndpointAuthMethod?: TokenEndpointAuthMethod | undefined;
  },
): Promise<McpTokenBundle> {
  const method = params.tokenEndpointAuthMethod ?? (params.clientSecret ? "client_secret_post" : "none");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: params.clientId,
    code_verifier: params.codeVerifier,
  });
  if (method === "client_secret_post" && params.clientSecret) body.set("client_secret", params.clientSecret);
  if (params.resource) body.set("resource", params.resource);

  return tokenRequest(tokenEndpoint, body, method, params.clientId, params.clientSecret);
}

/** Refresh an access token using a refresh token. */
export async function refreshAccessToken(
  tokenEndpoint: string,
  params: {
    refreshToken: string;
    clientId: string;
    clientSecret?: string | undefined;
    /** RFC 8707 resource the original grant was bound to, re-sent on refresh
     * so the AS issues the new token for the same audience; omitted when
     * unknown. */
    resource?: string | undefined;
    tokenEndpointAuthMethod?: TokenEndpointAuthMethod | undefined;
  },
): Promise<McpTokenBundle> {
  const method = params.tokenEndpointAuthMethod ?? (params.clientSecret ? "client_secret_post" : "none");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
    client_id: params.clientId,
  });
  if (method === "client_secret_post" && params.clientSecret) body.set("client_secret", params.clientSecret);
  if (params.resource) body.set("resource", params.resource);

  return tokenRequest(tokenEndpoint, body, method, params.clientId, params.clientSecret);
}

/** Revoke a token (best-effort). */
export async function revokeToken(revocationEndpoint: string, token: string, clientId: string): Promise<void> {
  const body = new URLSearchParams({ token, client_id: clientId });
  const u = new URL(revocationEndpoint);
  const isHttps = u.protocol === "https:";
  const opts: RequestOptions | HttpsRequestOptions = {
    method: "POST",
    hostname: u.hostname,
    port: u.port || (isHttps ? 443 : 80),
    path: u.pathname + u.search,
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Content-Length": Buffer.byteLength(body.toString()),
    },
  };
  await new Promise<void>((resolve) => {
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const req = reqFn(opts, (res) => {
      res.resume();
      res.on("end", () => resolve());
    });
    req.on("error", () => resolve());
    req.write(body.toString());
    req.end();
  });
}

/** POST to a token endpoint with form-encoded body and parse the response. */
async function tokenRequest(
  tokenEndpoint: string,
  body: URLSearchParams,
  method: TokenEndpointAuthMethod = "none",
  clientId?: string,
  clientSecret?: string,
): Promise<McpTokenBundle> {
  const u = new URL(tokenEndpoint);
  const isHttps = u.protocol === "https:";
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "Content-Length": String(Buffer.byteLength(body.toString())),
  };
  if (method === "client_secret_basic" && clientId && clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  }
  const opts: RequestOptions | HttpsRequestOptions = {
    method: "POST",
    hostname: u.hostname,
    port: u.port || (isHttps ? 443 : 80),
    path: u.pathname + u.search,
    headers,
  };
  return new Promise((resolve, reject) => {
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const req = reqFn(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf-8");
        if ((res.statusCode ?? 0) >= 400) {
          reject(new Error(`token endpoint ${res.statusCode}: ${text.slice(0, 300)}`));
          return;
        }
        try {
          const parsed = JSON.parse(text) as {
            access_token?: string | undefined;
            token_type?: string | undefined;
            expires_in?: number | undefined;
            refresh_token?: string | undefined;
            scope?: string | undefined;
            error?: string | undefined;
            error_description?: string | undefined;
          };
          if (parsed.error) {
            reject(new Error(`token error: ${parsed.error} ${parsed.error_description ?? ""}`));
            return;
          }
          if (!parsed.access_token) {
            reject(new Error(`token response missing access_token: ${text.slice(0, 200)}`));
            return;
          }
          const bundle: McpTokenBundle = {
            accessToken: parsed.access_token,
            tokenType: parsed.token_type ?? "Bearer",
            expiresAt: typeof parsed.expires_in === "number" ? Date.now() + parsed.expires_in * 1000 : undefined,
            refreshToken: parsed.refresh_token,
            scope: parsed.scope,
          };
          resolve(bundle);
        } catch (e) {
          reject(new Error(`token response invalid JSON: ${(e as Error).message}`));
        }
      });
    });
    req.on("error", reject);
    req.write(body.toString());
    req.end();
  });
}

// ---------------------------------------------------------------------------
// High-level orchestration
// ---------------------------------------------------------------------------

/** Pick a free loopback TCP port for the redirect listener. We bind to port
 * 0 and immediately close; there's an inherent race but it's acceptable for
 * a local dev tool. */
