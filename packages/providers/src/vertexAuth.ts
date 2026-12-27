// Google Vertex auth without a cloud SDK: explicit token, Application Default
// Credentials (authorized_user / service_account JSON), or the GCE metadata
// server. Mirrors what the official Google auth libraries resolve.

import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const METADATA_URL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const ADC_PATH = join(homedir(), ".config", "gcloud", "application_default_credentials.json");

interface CachedToken {
  token: string;
  expiresAt: number;
}

let cached: CachedToken | undefined;

function isVertexHost(hostname: string): boolean {
  return hostname === "aiplatform.googleapis.com" || hostname.endsWith("-aiplatform.googleapis.com");
}

/** True when a base URL points at Vertex's Gemini publisher endpoint. */
export function isVertexGeminiBaseURL(baseURL: string): boolean {
  try {
    const url = new URL(baseURL);
    return isVertexHost(url.hostname) && url.pathname.includes("/publishers/google/models");
  } catch {
    return false;
  }
}

/** True when a base URL points at Vertex's Anthropic publisher endpoint. */
export function isVertexAnthropicBaseURL(baseURL: string): boolean {
  try {
    const url = new URL(baseURL);
    return isVertexHost(url.hostname) && url.pathname.includes("/publishers/anthropic/models");
  } catch {
    return false;
  }
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

async function exchange(body: URLSearchParams): Promise<CachedToken> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Vertex token exchange failed (${res.status}): ${text.slice(0, 200)}`);
  }
  const json = (await res.json()) as {
    access_token?: string | undefined;
    expires_in?: number | undefined;
  };
  if (!json.access_token) throw new Error("Vertex token exchange returned no access_token");
  return {
    token: json.access_token,
    expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
  };
}

async function fromServiceAccount(cred: { client_email?: string | undefined; private_key?: string | undefined }): Promise<CachedToken> {
  if (!cred.client_email || !cred.private_key) {
    throw new Error("GOOGLE_APPLICATION_CREDENTIALS service_account is missing email/key");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64url(
    JSON.stringify({
      iss: cred.client_email,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
    }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claim}`);
  signer.end();
  const signature = base64url(signer.sign(cred.private_key));
  return exchange(
    new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claim}.${signature}`,
    }),
  );
}

async function fromAuthorizedUser(cred: {
  client_id?: string | undefined;
  client_secret?: string | undefined;
  refresh_token?: string | undefined;
}): Promise<CachedToken> {
  if (!cred.client_id || !cred.client_secret || !cred.refresh_token) {
    throw new Error("GOOGLE_APPLICATION_CREDENTIALS authorized_user is incomplete");
  }
  return exchange(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: cred.client_id,
      client_secret: cred.client_secret,
      refresh_token: cred.refresh_token,
    }),
  );
}

async function fromFile(path: string): Promise<CachedToken> {
  const cred = JSON.parse(await readFile(path, "utf-8")) as {
    type?: string | undefined;
    client_email?: string | undefined;
    private_key?: string | undefined;
    client_id?: string | undefined;
    client_secret?: string | undefined;
    refresh_token?: string | undefined;
  };
  return cred.type === "service_account" ? fromServiceAccount(cred) : fromAuthorizedUser(cred);
}

async function fromMetadata(): Promise<CachedToken> {
  const res = await fetch(METADATA_URL, {
    headers: { "Metadata-Flavor": "Google" },
    signal: AbortSignal.timeout(1000),
  });
  if (!res.ok) throw new Error(`metadata token failed (${res.status})`);
  const json = (await res.json()) as {
    access_token?: string | undefined;
    expires_in?: number | undefined;
  };
  if (!json.access_token) throw new Error("metadata returned no access_token");
  return {
    token: json.access_token,
    expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
  };
}

/** Resolve a Vertex access token. An explicit token (the provider `apiKey`)
 * wins, then ADC (service account / authorized user), then the metadata
 * server. Tokens are cached until shortly before expiry. */
export async function resolveVertexAccessToken(explicit?: string): Promise<string> {
  if (explicit && explicit.length > 0) return explicit;
  const envToken = process.env.GOOGLE_VERTEX_ACCESS_TOKEN;
  if (envToken) return envToken;
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const path = process.env.GOOGLE_APPLICATION_CREDENTIALS ?? ADC_PATH;
  try {
    cached = await fromFile(path);
    return cached.token;
  } catch (fileErr) {
    try {
      cached = await fromMetadata();
      return cached.token;
    } catch {
      throw new Error(
        "Vertex: no access token. Pass `apiKey`, set GOOGLE_VERTEX_ACCESS_TOKEN, " +
          "or provide Application Default Credentials " +
          `(${path}: ${(fileErr as Error).message}).`,
      );
    }
  }
}

/** Test hook: forget the cached ADC token. */
export function resetVertexTokenCache(): void {
  cached = undefined;
}
