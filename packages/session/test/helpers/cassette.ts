/**
 * HTTP cassette record/replay for behavior tests: real provider traffic is
 * recorded once into a versioned JSON envelope, then replayed deterministically
 * with no network. Design rules distilled from practice:
 *
 * - Secrets never land on disk: a denylist of headers and query parameters is
 *   rewritten to [REDACTED] at record time, case-insensitively, plus userinfo.
 * - Replay claims interactions in recorded order; a claim validates method,
 *   URL, and the canonical (sorted-key) JSON body — a drifted request shape
 *   fails at the exact interaction that drifted, not at a distant assertion.
 * - Strictness cuts both ways: interactions never claimed when the cassette
 *   closes fail the test — a partial run means the cassette is stale.
 * - Mode resolution: CI always replays (a missing cassette is a failure);
 *   locally an existing cassette replays and a missing one records.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const REDACTED = "[REDACTED]";

const REDACT_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "set-cookie",
  "x-api-key",
  "x-goog-api-key",
  "x-amz-security-token",
  "anthropic-api-key",
  "openai-api-key",
]);

const REDACT_QUERY = new Set(["access_token", "api-key", "api_key", "apikey", "code", "key", "signature", "sig", "token"]);

export interface CassetteRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface CassetteResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface CassetteInteraction {
  kind: "http";
  request: CassetteRequest;
  response: CassetteResponse;
}

export interface Cassette {
  version: 1;
  metadata?: Record<string, unknown>;
  interactions: CassetteInteraction[];
}

export function redactUrl(raw: string): string {
  if (!URL.canParse(raw)) return raw;
  const url = new URL(raw);
  if (url.username) url.username = REDACTED;
  if (url.password) url.password = REDACTED;
  for (const key of [...url.searchParams.keys()]) {
    if (REDACT_QUERY.has(key.toLowerCase())) url.searchParams.set(key, REDACTED);
  }
  return url.toString();
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = REDACT_HEADERS.has(key.toLowerCase()) ? REDACTED : value;
  }
  return out;
}

/** Sorted-key canonical form so semantically identical bodies compare equal
 * regardless of the serializer's key order at record vs replay time. */
export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .toSorted()
        .map((key) => [key, canonicalizeJson((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/** Session ids, timestamps, and other per-run values legitimately embedded
 * in request bodies (system-prompt metadata, cache keys) must not count as
 * drift. The normalize hook rewrites them to stable placeholders at both
 * record and replay time, so the comparison measures the contract, not the
 * calendar. Applied before canonicalization. */
export type NormalizeBody = (body: string) => string;

function canonicalBody(body: string | undefined, normalize?: NormalizeBody): string {
  if (!body) return "";
  const rewritten = normalize ? normalize(body) : body;
  try {
    return JSON.stringify(canonicalizeJson(JSON.parse(rewritten)));
  } catch {
    return rewritten;
  }
}

function bodyHash(body: string | undefined, normalize?: NormalizeBody): string {
  return createHash("sha256").update(canonicalBody(body, normalize)).digest("hex").slice(0, 16);
}

export type CassetteMode = "record" | "replay";

/** CI never records — a missing cassette there is a test-authoring failure. */
export function resolveCassetteMode(path: string): CassetteMode {
  const forced = process.env.CODEPILOT_CASSETTE_MODE;
  if (forced === "record" || forced === "replay") return forced;
  const ci = process.env.CI;
  if (ci !== undefined && ci !== "" && ci !== "false" && ci !== "0") return "replay";
  return existsSync(path) ? "replay" : "record";
}

export interface CassetteHandle {
  /** The fetch implementation to inject or install. */
  fetch: typeof globalThis.fetch;
  /** Flush a recording to disk; in replay verify every interaction was claimed. */
  close(): void;
  readonly mode: CassetteMode;
}

function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function normalizeUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function normalizeMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof input === "object" && "method" in input && input.method) return input.method.toUpperCase();
  return "GET";
}

async function readBody(input: RequestInfo | URL, init?: RequestInit): Promise<string | undefined> {
  if (init?.body !== undefined) {
    if (typeof init.body === "string") return init.body;
    if (init.body instanceof URLSearchParams) return init.body.toString();
    if (init.body instanceof ArrayBuffer) return Buffer.from(init.body).toString("utf-8");
    if (ArrayBuffer.isView(init.body)) return Buffer.from(init.body.buffer).toString("utf-8");
    return String(init.body);
  }
  if (typeof input === "object" && "text" in input && typeof input.text === "function") {
    try {
      return await input.text();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Build a cassette-bound fetch. Recording passes through to the real network
 * and appends redacted interactions; replaying claims strictly in order. */
export function openCassette(
  path: string,
  opts?: {
    mode?: CassetteMode;
    metadata?: Record<string, unknown>;
    normalizeBody?: NormalizeBody;
  },
): CassetteHandle {
  const mode = opts?.mode ?? resolveCassetteMode(path);

  if (mode === "record") {
    const interactions: CassetteInteraction[] = [];
    const realFetch = globalThis.fetch;
    const recordFetch: typeof globalThis.fetch = async (input, init) => {
      const method = normalizeMethod(input, init);
      const url = normalizeUrl(input);
      const body = await readBody(input, init);
      const response = await realFetch(input as never, init as never);
      // The body can only be consumed once — buffer it here and hand the
      // caller a fresh Response over the same bytes so recording is invisible.
      const responseBody = await response.text();
      interactions.push({
        kind: "http",
        request: {
          method,
          url: redactUrl(url),
          headers: redactHeaders(headersToObject(new Headers(init?.headers as never))),
          ...(body !== undefined ? { body } : {}),
        },
        response: {
          status: response.status,
          headers: headersToObject(response.headers),
          body: responseBody,
        },
      });
      return new Response(responseBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    };
    return {
      mode,
      fetch: recordFetch,
      close: () => {
        const cassette: Cassette = {
          version: 1,
          ...(opts?.metadata ? { metadata: opts.metadata } : {}),
          interactions,
        };
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${JSON.stringify(cassette, null, 2)}\n`, "utf-8");
      },
    };
  }

  // Replay: strict ordered claiming with shape validation.
  const cassette = JSON.parse(readFileSync(path, "utf-8")) as Cassette;
  if (cassette.version !== 1) throw new Error(`unsupported cassette version in ${path}`);
  const claimed = new Set<number>();
  let cursor = 0;
  const replayFetch: typeof globalThis.fetch = async (input, init) => {
    const method = normalizeMethod(input, init);
    const url = normalizeUrl(input);
    const body = await readBody(input, init);
    const index = cursor;
    cursor += 1;
    const interaction = cassette.interactions[index];
    if (!interaction) {
      throw new Error(`cassette exhausted at interaction #${index}: ${method} ${url} — the session made more requests than were recorded`);
    }
    claimed.add(index);
    const drift: string[] = [];
    if (interaction.request.method !== method) drift.push(`method ${interaction.request.method} != ${method}`);
    if (interaction.request.url !== redactUrl(url) && interaction.request.url !== url) {
      drift.push(`url ${interaction.request.url} != ${url}`);
    }
    if (bodyHash(interaction.request.body, opts?.normalizeBody) !== bodyHash(body, opts?.normalizeBody)) {
      drift.push("request body shape drifted");
    }
    if (drift.length > 0) {
      throw new Error(`cassette drift at interaction #${index}: ${drift.join("; ")}`);
    }
    return new Response(interaction.response.body, {
      status: interaction.response.status,
      headers: interaction.response.headers,
    });
  };
  return {
    mode,
    fetch: replayFetch,
    close: () => {
      const unused = cassette.interactions.length - claimed.size;
      if (unused > 0) {
        throw new Error(`unused recorded interactions in ${path}: claimed ${claimed.size} of ${cassette.interactions.length} — the cassette is stale`);
      }
    },
  };
}

/** Install a cassette as the process-global fetch and restore on close —
 * integration tests patch once per file; parallel files run in separate
 * workers so there is no cross-talk. */
export function installCassette(
  path: string,
  opts?: {
    mode?: CassetteMode;
    metadata?: Record<string, unknown>;
    normalizeBody?: NormalizeBody;
  },
): CassetteHandle {
  const handle = openCassette(path, opts);
  const original = globalThis.fetch;
  globalThis.fetch = handle.fetch;
  const innerClose = handle.close;
  return {
    mode: handle.mode,
    fetch: handle.fetch,
    close: () => {
      globalThis.fetch = original;
      innerClose();
    },
  };
}
