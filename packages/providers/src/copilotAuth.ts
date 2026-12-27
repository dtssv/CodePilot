// GitHub device flow (RFC 8628) for Copilot sign-in: we show a short user code,
// the user approves it in a browser, then we poll for the access token. No
// client secret and no loopback listener, so the same flow works from the CLI,
// Desktop and the IDE hosts.

const DEVICE_CODE_URL = "https://github.com/login/device/code";
const ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";

/**
 * Public client id for the Copilot device grant. Device grants carry no client
 * secret, so this value is not a credential — it only identifies which app is
 * asking. Override with `CODEPILOT_GITHUB_CLIENT_ID` to use your own OAuth App.
 */
export const DEFAULT_GITHUB_CLIENT_ID = "Iv1.b507a08c87ecfe98";

/** Resolve the client id: explicit > env > built-in. */
export function resolveGithubClientId(explicit?: string): string {
  const raw = explicit ?? process.env.CODEPILOT_GITHUB_CLIENT_ID;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : DEFAULT_GITHUB_CLIENT_ID;
}

export interface CopilotDeviceCode {
  /** Opaque code we poll with — never show this to the user. */
  deviceCode: string;
  /** Short code the user types at `verificationUri`. */
  userCode: string;
  verificationUri: string;
  /** Seconds until the code (and the whole grant) expires. */
  expiresIn: number;
  /** Minimum seconds between polls, per GitHub's response. */
  interval: number;
}

export interface CopilotAuthResult {
  accessToken: string;
  tokenType: string;
  scope?: string | undefined;
  /** Epoch ms when the access token expires, when GitHub returns `expires_in`. */
  expiresAt?: number | undefined;
  /** Refresh token returned when expiring user tokens are enabled on the OAuth App. */
  refreshToken?: string | undefined;
  /** Epoch ms when the refresh token expires, when GitHub returns `refresh_token_expires_in`. */
  refreshTokenExpiresAt?: number | undefined;
}

/** Return true when a stored expiry timestamp is within `skewMs` of expiring. */
export function isCopilotTokenExpiring(expiresAt: number | undefined, skewMs = 60_000, now = Date.now()): boolean {
  return typeof expiresAt === "number" && Number.isFinite(expiresAt) && now >= expiresAt - skewMs;
}

export interface RefreshCopilotTokenOptions {
  clientId?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

/** Exchange a GitHub OAuth refresh token for a fresh access token. */
export async function refreshCopilotAccessToken(refreshToken: string, opts: RefreshCopilotTokenOptions = {}): Promise<CopilotAuthResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(ACCESS_TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: resolveGithubClientId(opts.clientId),
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).toString(),
  });
  const text = await res.text();
  const data = parseJson<{
    access_token?: string | undefined;
    token_type?: string | undefined;
    scope?: string | undefined;
    expires_in?: number | undefined;
    refresh_token?: string | undefined;
    refresh_token_expires_in?: number | undefined;
    error?: string | undefined;
    error_description?: string | undefined;
  }>(text, "refresh token");
  if (!res.ok || data.error || !data.access_token) {
    throw new Error(`GitHub token refresh failed: ${data.error ?? res.status} ${data.error_description ?? ""}`.trim());
  }
  const now = Date.now();
  return {
    accessToken: data.access_token,
    tokenType: data.token_type ?? "bearer",
    ...(data.scope ? { scope: data.scope } : {}),
    ...(typeof data.expires_in === "number" ? { expiresAt: now + data.expires_in * 1000 } : {}),
    ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
    ...(typeof data.refresh_token_expires_in === "number" ? { refreshTokenExpiresAt: now + data.refresh_token_expires_in * 1000 } : {}),
  };
}

export interface StartDeviceFlowOptions {
  clientId?: string | undefined;
  /** GitHub scopes. Copilot only needs the account identity. */
  scope?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

/** Ask GitHub for a device + user code. Throws on a non-JSON or error reply. */
export async function startCopilotDeviceFlow(opts: StartDeviceFlowOptions = {}): Promise<CopilotDeviceCode> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    client_id: resolveGithubClientId(opts.clientId),
    scope: opts.scope ?? "read:user",
  });
  const res = await fetchImpl(DEVICE_CODE_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GitHub device code request failed: ${res.status} ${text.slice(0, 200)}`);
  }
  const data = parseJson<{
    device_code?: string | undefined;
    user_code?: string | undefined;
    verification_uri?: string | undefined;
    expires_in?: number | undefined;
    interval?: number | undefined;
    error?: string | undefined;
    error_description?: string | undefined;
  }>(text, "device code");
  if (data.error) {
    throw new Error(`GitHub device code error: ${data.error} ${data.error_description ?? ""}`.trim());
  }
  if (!data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error("GitHub device code response is missing device_code / user_code / verification_uri");
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    // GitHub has always returned these; the spec defaults are the fallback.
    expiresIn: typeof data.expires_in === "number" ? data.expires_in : 900,
    interval: typeof data.interval === "number" ? data.interval : 5,
  };
}

/** Terminal errors the poll loop must surface rather than retry. */
export class CopilotAuthError extends Error {
  constructor(
    message: string,
    readonly code: "expired_token" | "access_denied" | "cancelled" | "device_flow_disabled",
  ) {
    super(message);
    this.name = "CopilotAuthError";
  }
}

export interface PollDeviceFlowOptions {
  clientId?: string | undefined;
  /** Override the poll interval (seconds); tests use a tiny value. */
  intervalSeconds?: number | undefined;
  /** Hard stop; defaults to the code's own `expiresIn`. */
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  fetchImpl?: typeof fetch | undefined;
  /** Called when a transient failure pushes the next poll out. */
  onSlowDown?: ((intervalSeconds: number) => void) | undefined;
}

/**
 * Poll until the user approves, denies, or the code expires. Resolves with the
 * access token. `authorization_pending` and `slow_down` are transient and only
 * affect the delay; every other error is terminal.
 */
export async function pollCopilotDeviceFlow(code: CopilotDeviceCode, opts: PollDeviceFlowOptions = {}): Promise<CopilotAuthResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const clientId = resolveGithubClientId(opts.clientId);
  // Clamp below 1s only for tests; production takes GitHub's own interval.
  let intervalMs = Math.max(0.001, opts.intervalSeconds ?? code.interval) * 1000;
  const deadline = Date.now() + (opts.timeoutMs ?? code.expiresIn * 1000);

  for (;;) {
    if (opts.signal?.aborted) {
      throw new CopilotAuthError("Copilot authorization cancelled", "cancelled");
    }
    if (Date.now() >= deadline) {
      throw new CopilotAuthError("The GitHub device code expired", "expired_token");
    }
    await sleep(intervalMs, opts.signal);

    const res = await fetchImpl(ACCESS_TOKEN_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: clientId,
        device_code: code.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString(),
    });
    const text = await res.text();
    const data = parseJson<{
      access_token?: string | undefined;
      token_type?: string | undefined;
      scope?: string | undefined;
      expires_in?: number | undefined;
      refresh_token?: string | undefined;
      refresh_token_expires_in?: number | undefined;
      error?: string | undefined;
      error_description?: string | undefined;
    }>(text, "access token");
    if (data.access_token) {
      const now = Date.now();
      return {
        accessToken: data.access_token,
        tokenType: data.token_type ?? "bearer",
        ...(data.scope ? { scope: data.scope } : {}),
        ...(typeof data.expires_in === "number" ? { expiresAt: now + data.expires_in * 1000 } : {}),
        ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
        ...(typeof data.refresh_token_expires_in === "number"
          ? {
              refreshTokenExpiresAt: now + data.refresh_token_expires_in * 1000,
            }
          : {}),
      };
    }
    switch (data.error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        // GitHub asks for at least +5s between polls.
        intervalMs += 5_000;
        opts.onSlowDown?.(Math.round(intervalMs / 1000));
        continue;
      case "expired_token":
        throw new CopilotAuthError("The GitHub device code expired", "expired_token");
      case "access_denied":
        throw new CopilotAuthError("Authorization was denied on GitHub", "access_denied");
      case "device_flow_disabled":
        throw new CopilotAuthError("Device flow is disabled for this OAuth App — enable it in the GitHub App settings", "device_flow_disabled");
      default:
        throw new Error(`GitHub token poll failed: ${data.error ?? res.status} ${data.error_description ?? ""}`.trim());
    }
  }
}

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`GitHub ${what} response is not JSON: ${text.slice(0, 200)}`);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CopilotAuthError("Copilot authorization cancelled", "cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new CopilotAuthError("Copilot authorization cancelled", "cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
