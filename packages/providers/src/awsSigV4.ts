// AWS SigV4 for Bedrock's OpenAI-compatible endpoint. Resolves credentials
// from env, ~/.aws/credentials, ECS, or EC2 IMDSv2, matching the standard
// SDK provider chain without pulling in the AWS SDK.

import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
  /** Epoch ms; credentials are refreshed shortly before this. */
  expiration?: number | undefined;
}

interface CachedCredentials {
  value: AwsCredentials;
  expiresAt: number;
}

let cached: CachedCredentials | undefined;

function envCredentials(): AwsCredentials | undefined {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) return undefined;
  return {
    accessKeyId,
    secretAccessKey,
    sessionToken: process.env.AWS_SESSION_TOKEN,
  };
}

function parseIni(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let section = "default";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      out[section] ??= {};
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    out[section] ??= {};
    out[section]![line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

async function fileCredentials(): Promise<AwsCredentials | undefined> {
  const path = process.env.AWS_SHARED_CREDENTIALS_FILE ?? join(homedir(), ".aws", "credentials");
  const profile = process.env.AWS_PROFILE ?? "default";
  try {
    const parsed = parseIni(await readFile(path, "utf-8"));
    const section = parsed[profile] ?? parsed.default;
    if (!section?.aws_access_key_id || !section.aws_secret_access_key) return undefined;
    return {
      accessKeyId: section.aws_access_key_id,
      secretAccessKey: section.aws_secret_access_key,
      sessionToken: section.aws_session_token,
    };
  } catch {
    return undefined;
  }
}

interface JsonCredentials {
  AccessKeyId?: string | undefined;
  SecretAccessKey?: string | undefined;
  Token?: string | undefined;
  Expiration?: string | undefined;
}

function fromJson(json: JsonCredentials): AwsCredentials | undefined {
  if (!json.AccessKeyId || !json.SecretAccessKey) return undefined;
  const exp = json.Expiration ? Date.parse(json.Expiration) : undefined;
  return {
    accessKeyId: json.AccessKeyId,
    secretAccessKey: json.SecretAccessKey,
    sessionToken: json.Token,
    expiration: Number.isFinite(exp) ? exp : undefined,
  };
}

async function containerCredentials(fetchImpl: typeof fetch): Promise<AwsCredentials | undefined> {
  const relative = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  const full = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  const url = relative ? `http://169.254.170.2${relative}` : full;
  if (!url) return undefined;
  try {
    const res = await fetchImpl(url, {
      ...(process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN
        ? {
            headers: {
              authorization: process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN,
            },
          }
        : {}),
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return undefined;
    return fromJson((await res.json()) as JsonCredentials);
  } catch {
    return undefined;
  }
}

async function imdsCredentials(fetchImpl: typeof fetch): Promise<AwsCredentials | undefined> {
  const base = "http://169.254.169.254/latest";
  try {
    const tokenRes = await fetchImpl(`${base}/api/token`, {
      method: "PUT",
      headers: { "x-aws-ec2-metadata-token-ttl-seconds": "21600" },
      signal: AbortSignal.timeout(500),
    });
    if (!tokenRes.ok) return undefined;
    const token = await tokenRes.text();
    const headers = { "x-aws-ec2-metadata-token": token };
    const roleRes = await fetchImpl(`${base}/meta-data/iam/security-credentials/`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!roleRes.ok) return undefined;
    const role = (await roleRes.text()).trim().split("\n")[0];
    if (!role) return undefined;
    const credRes = await fetchImpl(`${base}/meta-data/iam/security-credentials/${role}`, {
      headers,
      signal: AbortSignal.timeout(500),
    });
    if (!credRes.ok) return undefined;
    return fromJson((await credRes.json()) as JsonCredentials);
  } catch {
    return undefined;
  }
}

/** Standard AWS credential chain, cached until shortly before expiry. */
async function resolveAwsCredentials(fetchImpl: typeof fetch = fetch): Promise<AwsCredentials> {
  if (cached && cached.expiresAt - 60_000 > Date.now()) {
    return cached.value;
  }
  const value = envCredentials() ?? (await fileCredentials()) ?? (await containerCredentials(fetchImpl)) ?? (await imdsCredentials(fetchImpl));
  if (!value) {
    throw new Error(
      "AWS credentials not found. Set AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY " + "(+ AWS_SESSION_TOKEN), configure ~/.aws/credentials, or attach an IAM role.",
    );
  }
  cached = {
    value,
    expiresAt: value.expiration ?? Date.now() + 15 * 60_000,
  };
  return value;
}

/** Test hook: forget cached credentials. */
export function resetAwsCredentialCache(): void {
  cached = undefined;
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function amzDate(now: Date): string {
  return now.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

function canonicalQuery(url: URL): string {
  const pairs: string[] = [];
  for (const [k, v] of url.searchParams) {
    pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  return pairs.sort().join("&");
}

function canonicalHeaders(headers: Headers): {
  canonical: string;
  signed: string;
} {
  const entries: Array<[string, string]> = [];
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "content-length") return;
    entries.push([lower, value.trim().replace(/\s+/g, " ")]);
  });
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    canonical: entries.map(([k, v]) => `${k}:${v}\n`).join(""),
    signed: entries.map(([k]) => k).join(";"),
  };
}

/** Sign a request in place and return the headers to send. */
export function signAwsRequest(opts: {
  url: string;
  method: string;
  headers: Headers;
  body: string | Buffer;
  region: string;
  service: string;
  credentials: AwsCredentials;
  now?: Date | undefined;
}): Headers {
  const url = new URL(opts.url);
  const now = opts.now ?? new Date();
  const stamp = amzDate(now);
  const date = stamp.slice(0, 8);
  const payloadHash = sha256Hex(opts.body);
  const headers = new Headers(opts.headers);
  headers.set("host", url.host);
  headers.set("x-amz-date", stamp);
  // S3 requires the payload hash as a header; other services carry it only in
  // the canonical request (matches the AWS SDK behaviour and published vectors).
  if (opts.service === "s3") headers.set("x-amz-content-sha256", payloadHash);
  if (opts.credentials.sessionToken) {
    headers.set("x-amz-security-token", opts.credentials.sessionToken);
  }
  const { canonical, signed } = canonicalHeaders(headers);
  const canonicalRequest = [opts.method, url.pathname || "/", canonicalQuery(url), canonical, signed, payloadHash].join("\n");
  const scope = `${date}/${opts.region}/${opts.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256Hex(canonicalRequest)].join("\n");
  let key: Buffer = hmac(`AWS4${opts.credentials.secretAccessKey}`, date);
  key = hmac(key, opts.region);
  key = hmac(key, opts.service);
  key = hmac(key, "aws4_request");
  const signature = createHmac("sha256", key).update(stringToSign).digest("hex");
  headers.set("authorization", `AWS4-HMAC-SHA256 Credential=${opts.credentials.accessKeyId}/${scope}, ` + `SignedHeaders=${signed}, Signature=${signature}`);
  return headers;
}

/** A fetch-compatible implementation that signs each request with SigV4. */
export function createAwsSigV4Fetch(opts: { region: string; service?: string | undefined; fetchImpl?: typeof fetch | undefined }): typeof fetch {
  const baseFetch = opts.fetchImpl ?? fetch;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = request.body ? Buffer.from(await request.clone().arrayBuffer()) : Buffer.alloc(0);
    const credentials = await resolveAwsCredentials(baseFetch);
    const headers = signAwsRequest({
      url: request.url,
      method: request.method,
      headers: request.headers,
      body,
      region: opts.region,
      service: opts.service ?? "bedrock",
      credentials,
    });
    return baseFetch(request.url, {
      method: request.method,
      headers,
      ...(request.body ? { body } : {}),
      signal: request.signal,
    });
  }) as typeof fetch;
}
