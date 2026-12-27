/**
 * xAI subscription sign-in (SuperGrok / X Premium): RFC 8628 device
 * authorization against auth.x.ai. The access token authenticates requests
 * as a bearer token; refresh tokens carry the session and may rotate.
 */

const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const XAI_SCOPE = "openid profile email offline_access grok-cli:access api:access";
const XAI_DEVICE_CODE_URL = "https://auth.x.ai/oauth2/device/code";
const XAI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
// Refresh ahead of the reported expiry so a token never dies mid-request.
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_LIFETIME_SECONDS = 3600;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;

export interface XaiCredential {
  access: string;
  refresh: string;
  /** Epoch ms after which the access token should be refreshed. */
  expiresAt: number;
}

interface XaiDeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | undefined;
  intervalSeconds: number;
  expiresInSeconds: number;
}

type JsonObject = Record<string, unknown>;

function requiredString(body: JsonObject, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid xAI OAuth response field: ${field}`);
  }
  return value;
}

function positiveNumber(body: JsonObject, field: string): number {
  const value = body[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid xAI OAuth response field: ${field}`);
  }
  return value;
}

/** The verification URI is opened in the user's browser; only https is
 * trusted — anything else could make the opener launch an arbitrary scheme. */
export function validateVerificationUri(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Untrusted verification URI in xAI OAuth response");
  }
  if (url.protocol !== "https:") {
    throw new Error("Untrusted verification URI in xAI OAuth response");
  }
  return url.href;
}

interface OAuthHttpResponse {
  ok: boolean;
  status: number;
  body: JsonObject;
}

async function postForm(url: string, fields: Record<string, string>, signal?: AbortSignal): Promise<OAuthHttpResponse> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields),
      signal: signal ?? null,
    });
  } catch (error) {
    if (signal?.aborted) throw new Error("Login cancelled");
    throw error;
  }
  let body: JsonObject;
  try {
    const parsed: unknown = await response.json();
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
  } catch {
    if (signal?.aborted) throw new Error("Login cancelled");
    throw new Error(`xAI OAuth returned invalid JSON (HTTP ${response.status})`);
  }
  return { ok: response.ok, status: response.status, body };
}

function requestFailure(action: string, response: OAuthHttpResponse): Error {
  const error = typeof response.body.error === "string" ? response.body.error : undefined;
  const description = typeof response.body.error_description === "string" ? response.body.error_description : undefined;
  const detail = [error, description].filter(Boolean).join(": ");
  return new Error(`xAI OAuth ${action} failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
}

/** RFC 8628 permits interval 0; non-positive or malformed values fall back
 * to the poller default rather than failing the login. */
export function parseXaiDeviceCode(body: JsonObject): XaiDeviceAuthorization {
  const interval = body.interval;
  const verificationUriComplete =
    typeof body.verification_uri_complete === "string" && body.verification_uri_complete.length > 0
      ? validateVerificationUri(body.verification_uri_complete)
      : undefined;
  return {
    deviceCode: requiredString(body, "device_code"),
    userCode: requiredString(body, "user_code"),
    verificationUri: validateVerificationUri(requiredString(body, "verification_uri")),
    ...(verificationUriComplete !== undefined ? { verificationUriComplete } : {}),
    intervalSeconds: typeof interval === "number" && Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_POLL_INTERVAL_SECONDS,
    expiresInSeconds: positiveNumber(body, "expires_in"),
  };
}

/** xAI may omit refresh_token on refresh when the token is not rotated —
 * the previous one stays valid — and may omit expires_in entirely. */
export function xaiCredentialFromTokenResponse(body: JsonObject, previousRefreshToken?: string): XaiCredential {
  const access = requiredString(body, "access_token");
  const refresh = body.refresh_token === undefined && previousRefreshToken ? previousRefreshToken : requiredString(body, "refresh_token");
  const expiresInSeconds = body.expires_in === undefined ? DEFAULT_TOKEN_LIFETIME_SECONDS : positiveNumber(body, "expires_in");
  return {
    access,
    refresh,
    expiresAt: Date.now() + expiresInSeconds * 1000 - REFRESH_SKEW_MS,
  };
}

export async function startXaiDeviceAuthorization(signal?: AbortSignal): Promise<XaiDeviceAuthorization> {
  const response = await postForm(XAI_DEVICE_CODE_URL, { client_id: XAI_CLIENT_ID, scope: XAI_SCOPE, referrer: "codepilot" }, signal);
  if (!response.ok) throw requestFailure("device authorization", response);
  return parseXaiDeviceCode(response.body);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Poll the device grant until the user authorizes, the code expires, or
 * the signal aborts. Honors slow_down back-pressure per RFC 8628. */
export async function pollXaiDeviceAuthorization(device: XaiDeviceAuthorization, signal?: AbortSignal): Promise<XaiCredential> {
  let interval = device.intervalSeconds;
  const deadline = Date.now() + device.expiresInSeconds * 1000;
  for (;;) {
    await sleep(interval * 1000);
    if (signal?.aborted) throw new Error("Login cancelled");
    if (Date.now() > deadline) throw new Error("xAI device authorization expired. Please restart login.");
    const response = await postForm(
      XAI_TOKEN_URL,
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: XAI_CLIENT_ID,
        device_code: device.deviceCode,
      },
      signal,
    );
    if (response.ok) {
      return xaiCredentialFromTokenResponse(response.body);
    }
    const error = response.body.error;
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      const next = response.body.interval;
      interval = typeof next === "number" && next > 0 ? next : interval + 5;
      continue;
    }
    if (error === "access_denied" || error === "authorization_denied") {
      throw new Error("xAI device authorization was denied.");
    }
    if (error === "expired_token") {
      throw new Error("xAI device authorization expired. Please restart login.");
    }
    throw requestFailure("device token polling", response);
  }
}

export async function refreshXaiCredential(credential: XaiCredential, signal?: AbortSignal): Promise<XaiCredential> {
  const response = await postForm(
    XAI_TOKEN_URL,
    {
      grant_type: "refresh_token",
      client_id: XAI_CLIENT_ID,
      refresh_token: credential.refresh,
    },
    signal,
  );
  if (!response.ok) throw requestFailure("token refresh", response);
  return xaiCredentialFromTokenResponse(response.body, credential.refresh);
}

export function isXaiCredentialExpiring(credential: XaiCredential, now = Date.now()): boolean {
  return credential.expiresAt <= now;
}
