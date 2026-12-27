/**
 * Kimi Code subscription sign-in: RFC 8628 device authorization against
 * auth.kimi.com with JSON responses. The access token authenticates requests
 * to the coding API as a bearer token; refresh tokens carry the session.
 */

const CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const DEFAULT_OAUTH_HOST = "https://auth.kimi.com";
const DEVICE_CODE_TIMEOUT_SECONDS = 15 * 60;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const REQUEST_TIMEOUT_MS = 30 * 1000;
// Refresh before real expiry so a request never starts near the boundary.
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;

export interface KimiCredential {
  access: string;
  refresh: string;
  /** Epoch ms after which the access token should be refreshed. */
  expiresAt: number;
}

interface KimiDeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  intervalSeconds: number;
  expiresInSeconds: number;
}

function oauthHost(): string {
  return (process.env.KIMI_CODE_OAUTH_HOST || process.env.KIMI_OAUTH_HOST || DEFAULT_OAUTH_HOST).replace(/\/+$/, "");
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), signal]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

function form(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const json = await response.json();
    return json && typeof json === "object" ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function startKimiDeviceAuthorization(signal?: AbortSignal): Promise<KimiDeviceAuthorization> {
  const response = await fetch(`${oauthHost()}/api/oauth/device_authorization`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: form({ client_id: CLIENT_ID }),
    signal: requestSignal(signal),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Kimi device authorization failed with status ${response.status}${text ? `: ${text}` : ""}`);
  }
  const json = await readJson(response);
  const deviceCode = json?.device_code;
  const userCode = json?.user_code;
  const verificationUri = json?.verification_uri;
  const verificationUriComplete = json?.verification_uri_complete;
  if (typeof deviceCode !== "string" || typeof userCode !== "string" || typeof verificationUri !== "string" || typeof verificationUriComplete !== "string") {
    throw new Error(`Invalid Kimi device authorization response: ${JSON.stringify(json)}`);
  }
  const interval = json?.interval;
  const expiresIn = json?.expires_in;
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
    intervalSeconds: typeof interval === "number" && Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_POLL_INTERVAL_SECONDS,
    expiresInSeconds: typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEVICE_CODE_TIMEOUT_SECONDS,
  };
}

export function parseKimiTokenResponse(json: Record<string, unknown> | null): KimiCredential {
  const access = json?.access_token;
  const refresh = json?.refresh_token;
  const expiresIn = json?.expires_in;
  if (
    typeof access !== "string" ||
    !access ||
    typeof refresh !== "string" ||
    !refresh ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw new Error(`Kimi token response missing fields: ${JSON.stringify(json)}`);
  }
  return {
    access,
    refresh,
    expiresAt: Date.now() + expiresIn * 1000 - EXPIRY_MARGIN_MS,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Poll the device grant until the user authorizes, the code expires, or the
 * signal aborts. Honors slow_down back-pressure per RFC 8628. */
export async function pollKimiDeviceAuthorization(device: KimiDeviceAuthorization, signal?: AbortSignal): Promise<KimiCredential> {
  let interval = device.intervalSeconds;
  const deadline = Date.now() + device.expiresInSeconds * 1000;
  for (;;) {
    await sleep(interval * 1000);
    if (signal?.aborted) throw new Error("Login cancelled");
    if (Date.now() > deadline) throw new Error("Kimi device authorization expired. Please restart login.");
    const response = await fetch(`${oauthHost()}/api/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form({
        client_id: CLIENT_ID,
        device_code: device.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      signal: requestSignal(signal),
    });
    const json = await readJson(response);
    if (response.ok && typeof json?.access_token === "string") {
      return parseKimiTokenResponse(json);
    }
    const error = json?.error;
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      const next = json?.interval;
      interval = typeof next === "number" && next > 0 ? next : interval + 5;
      continue;
    }
    if (error === "expired_token") throw new Error("Kimi device authorization expired. Please restart login.");
    if (error === "access_denied") throw new Error("Kimi login was denied.");
    const description = typeof json?.error_description === "string" ? `: ${json.error_description}` : "";
    throw new Error(`Kimi device token request failed (status ${response.status})${typeof error === "string" ? `: ${error}${description}` : ""}`);
  }
}

export async function refreshKimiCredential(credential: KimiCredential, signal?: AbortSignal): Promise<KimiCredential> {
  const response = await fetch(`${oauthHost()}/api/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: form({
      client_id: CLIENT_ID,
      refresh_token: credential.refresh,
      grant_type: "refresh_token",
    }),
    signal: requestSignal(signal),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Kimi token refresh failed with status ${response.status}${text ? `: ${text}` : ""}`);
  }
  return parseKimiTokenResponse(await readJson(response));
}

export function isKimiCredentialExpiring(credential: KimiCredential, now = Date.now()): boolean {
  return credential.expiresAt <= now;
}
