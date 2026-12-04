/**
 * Sign in with ChatGPT: browser-based PKCE flow against auth.openai.com that
 * yields API access tokens for a ChatGPT subscription. Public client — no
 * client secret; the issued client ID arrives in the redirect callback.
 * Access tokens are short-lived; refresh tokens carry the session.
 */

import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";

const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME_HINT = "CodePilot";
export const CHATGPT_CALLBACK_PORT = 1455;
const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PATH = "/auth/callback";
const REDIRECT_URI = `http://${CALLBACK_HOST}:${CHATGPT_CALLBACK_PORT}${CALLBACK_PATH}`;
const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const RESOURCE = "https://api.openai.com/v1";
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
// Refresh well before real expiry so a request never starts near the boundary.
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ChatGptCredential {
  access: string;
  refresh: string;
  /** Epoch ms after which the access token should be refreshed. */
  expiresAt: number;
  clientId: string;
  scopes: string[];
}

export interface ChatGptLoginResult {
  credential: ChatGptCredential;
}

export function generatePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function randomValue(): string {
  return randomBytes(32).toString("base64url");
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui;margin:4em auto;max-width:32em"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p></body></html>`;
}

function sendHtml(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(body);
}

interface AuthorizationResult {
  code: string;
  clientId: string;
}

function authorizationResultFromCallback(url: URL, expectedState: string): AuthorizationResult {
  const error = url.searchParams.get("error");
  if (error) throw new Error(`ChatGPT authorization failed: ${error}`);
  const code = url.searchParams.get("code");
  if (!code) throw new Error("Missing authorization code");
  const state = url.searchParams.get("state");
  if (state !== expectedState) throw new Error("OAuth state mismatch");
  const clientId = url.searchParams.get("client_id")?.trim();
  if (!clientId) throw new Error("callback did not contain an issued client ID");
  return { code, clientId };
}

/** Parse a user-pasted redirect URL (manual fallback when the loopback
 * callback cannot complete, e.g. remote/headless sign-in). */
export function authorizationResultFromManualInput(input: string, expectedState: string): AuthorizationResult {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("Paste the full callback URL from the browser");
  }
  const expected = new URL(REDIRECT_URI);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
    throw new Error(`The pasted callback URL must start with ${REDIRECT_URI}`);
  }
  return authorizationResultFromCallback(url, expectedState);
}

interface CallbackServer {
  server: Server;
  result: Promise<AuthorizationResult>;
}

/** Loopback redirect receiver on the fixed port the redirect URI is
 * registered against. Holding the port before opening the browser matters:
 * without it the callback reaches whatever else holds it (an unfinished
 * login elsewhere) and fails as a state mismatch there. */
function startCallbackServer(expectedState: string, signal?: AbortSignal): Promise<CallbackServer> {
  return new Promise((resolve, reject) => {
    let resolveResult!: (r: AuthorizationResult) => void;
    let rejectResult!: (e: Error) => void;
    const result = new Promise<AuthorizationResult>((res, rej) => {
      resolveResult = res;
      rejectResult = rej;
    });
    result.catch(() => undefined);
    const onAbort = () => rejectResult(new Error("Login cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });

    const server = createServer((request, response) => {
      try {
        const url = new URL(request.url || "", REDIRECT_URI);
        if (url.pathname !== CALLBACK_PATH) {
          sendHtml(response, 404, page("Not found", "Callback route not found."));
          return;
        }
        let authResult: AuthorizationResult;
        try {
          authResult = authorizationResultFromCallback(url, expectedState);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Invalid callback";
          sendHtml(response, 400, page("Sign-in failed", message));
          rejectResult(error instanceof Error ? error : new Error(message));
          return;
        }
        sendHtml(response, 200, page("ChatGPT connected", "Authentication completed. You can close this window."));
        resolveResult(authResult);
      } catch {
        sendHtml(response, 500, page("Error", "Internal error while processing the callback."));
      }
    });

    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        reject(new Error(
          `Port ${CHATGPT_CALLBACK_PORT} is in use, probably by an unfinished login in another session. Cancel that login and try again.`,
        ));
      } else {
        reject(error);
      }
    });
    server.listen(CHATGPT_CALLBACK_PORT, CALLBACK_HOST, () => {
      server.on("error", rejectResult);
      resolve({ server, result });
    });
  });
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  id_token?: unknown;
  scope?: unknown;
}

async function requestToken(body: URLSearchParams, signal?: AbortSignal): Promise<TokenResponse> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: signal ?? null,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`OpenAI OAuth token request failed (${response.status}): ${text || response.statusText}`);
  }
  const data: unknown = await response.json();
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("OpenAI OAuth token response must be an object");
  }
  return data as TokenResponse;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`OpenAI OAuth token response has invalid ${field}`);
  }
  return value;
}

/** The grant is only useful for direct API access when OpenAI included the
 * direct-token scope; anything else is a subscription without API sharing. */
export function credentialFromTokenResponse(token: TokenResponse, clientId: string): ChatGptCredential {
  const access = requireString(token.access_token, "access_token");
  const refresh = requireString(token.refresh_token, "refresh_token");
  const scope = requireString(token.scope, "scope");
  if (typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
    throw new Error("OpenAI OAuth token response has invalid expires_in");
  }
  const scopes = scope.trim().split(/\s+/).filter(Boolean);
  if (!scopes.includes(DIRECT_TOKEN_SCOPE)) {
    throw new Error(`OpenAI OAuth grant did not include ${DIRECT_TOKEN_SCOPE}`);
  }
  return {
    access,
    refresh,
    expiresAt: Date.now() + token.expires_in * 1000 - EXPIRY_MARGIN_MS,
    clientId,
    scopes,
  };
}

export async function exchangeChatGptCode(
  code: string,
  verifier: string,
  clientId: string,
  signal?: AbortSignal,
): Promise<ChatGptCredential> {
  const token = await requestToken(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      resource: RESOURCE,
    }),
    signal,
  );
  if (typeof token.id_token !== "string" || token.id_token.trim().length === 0) {
    throw new Error("OpenAI OAuth token response did not contain an ID token");
  }
  return credentialFromTokenResponse(token, clientId);
}

export async function refreshChatGptCredential(
  credential: ChatGptCredential,
  signal?: AbortSignal,
): Promise<ChatGptCredential> {
  if (!credential.clientId) {
    throw new Error("stored credential has no issued client ID; sign in with ChatGPT again");
  }
  const token = await requestToken(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: credential.clientId,
      refresh_token: credential.refresh,
      resource: RESOURCE,
    }),
    signal,
  );
  return credentialFromTokenResponse(token, credential.clientId);
}

export function isChatGptCredentialExpiring(credential: ChatGptCredential, now = Date.now()): boolean {
  return credential.expiresAt <= now;
}

export interface ChatGptLoginCallbacks {
  /** Called with the authorization URL once the loopback server holds the
   * port — the host opens the browser (and may surface the URL). */
  onAuthUrl: (url: string) => void;
  signal?: AbortSignal;
  /** OpenAI identifies each installation by a stable UUID. */
  deviceId?: string;
  /** When provided, the pasted final redirect URL races the loopback
   * callback — the fallback for environments where the browser cannot reach
   * the loopback server (remote host, container port-forwarding quirks).
   * The promise stays pending until the user pastes or the host settles it. */
  manualCode?: Promise<string>;
}

/** Browser sign-in with ChatGPT: loopback callback race against cancellation.
 * Returns the credential ready for persistence. */
export async function loginChatGpt(callbacks: ChatGptLoginCallbacks): Promise<ChatGptCredential> {
  if (!callbacks.deviceId || !UUID_PATTERN.test(callbacks.deviceId)) {
    throw new Error("Sign in with ChatGPT requires a device ID (UUID) for this installation");
  }
  const hostId = `urn:uuid:${callbacks.deviceId.toLowerCase()}`;
  const { verifier, challenge } = generatePkce();
  const state = randomValue();
  const nonce = randomValue();
  const callback = await startCallbackServer(state, callbacks.signal);

  const authorizationUrl = new URL(AUTHORIZE_URL);
  authorizationUrl.search = new URLSearchParams({
    client_id: DYNAMIC_CLIENT_ID,
    agent_name_hint: AGENT_NAME_HINT,
    ext_agent_host_id: hostId,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    resource: RESOURCE,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce,
  }).toString();
  callbacks.onAuthUrl(authorizationUrl.toString());

  try {
    const manualResult = callbacks.manualCode?.then((input) =>
      authorizationResultFromManualInput(input, state),
    );
    // A paste error rejects the race even while the browser flow is still
    // pending — surface it rather than swallowing, but never unhandled.
    manualResult?.catch(() => undefined);
    const result = manualResult
      ? await Promise.race([callback.result, manualResult])
      : await callback.result;
    return await exchangeChatGptCode(result.code, verifier, result.clientId, callbacks.signal);
  } finally {
    callback.server.close();
    // close() stops new connections but a browser preconnect/keep-alive socket
    // can stay attached; a later login on this port would then hit this stale
    // server and fail as a state mismatch. The page is sent — drop them all.
    callback.server.closeAllConnections();
  }
}
