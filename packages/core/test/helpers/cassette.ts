// Provider wire-traffic cassettes: record real HTTP request/response pairs
// once, replay them byte-for-byte in tests. Unlike the hand-synthesized frames in providerHarness (which encode
// what developers ASSUME the wire format is), a cassette is ground truth —
// it catches drift between our assumptions and what providers actually send.
//
// Modes:
//   replay (default): match requests in order, fail loud on any mismatch.
//   record (CASETTE_RECORD=1): proxy traffic to the real endpoint and write
//     the cassette, redacting secrets. Never runs in CI unknowingly because
//     it requires the env flag AND a reachable endpoint.
//
// The cassette stores response bodies as raw text. For SSE streams that is
// the exact byte stream the server sent, so replay exercises the adapter's
// streaming parser with frame-perfect fidelity.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

const InteractionSchema = z.object({
  request: z.object({
    method: z.string(),
    url: z.string(),
    /** SHA-256 of the raw request body — matching key, secrets never stored. */
    bodySha256: z.string(),
    /** Redacted request body for human inspection; secrets replaced. */
    bodyRedacted: z.string(),
  }),
  response: z.object({
    status: z.number(),
    /** Exact response body bytes as text — for SSE the full event stream. */
    body: z.string(),
  }),
});

const CassetteSchema = z.object({
  version: z.literal(1),
  metadata: z.object({
    provider: z.string(),
    model: z.string().optional(),
    recordedAt: z.string(),
    note: z.string().optional(),
  }),
  interactions: z.array(InteractionSchema),
});

export type Cassette = z.infer<typeof CassetteSchema>;
export type CassetteInteraction = z.infer<typeof InteractionSchema>;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Header/env values that must never land in a cassette, plus their
 * replacement marker. Extend when a provider adds a credential shape. */
const SECRET_HEADERS = ["authorization", "x-api-key", "api-key", "openai-api-key", "anthropic-api-key"];

export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 8) out = out.split(secret).join("<REDACTED>");
  }
  // Bearer tokens inline in bodies (rare but real in some proxy setups).
  out = out.replace(/Bearer\s+[A-Za-z0-9_\-.]{8,}/g, "Bearer <REDACTED>");
  return out;
}

/** Secrets worth redacting, harvested from the environment the record run
 * sees. Anything short is ignored — redaction must never corrupt payloads
 * with single-letter replacements. */
export function envSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.values(env).filter((v): v is string => typeof v === "string" && v.length >= 16);
}

export function loadCassette(path: string): Cassette {
  return CassetteSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function saveCassette(path: string, cassette: Cassette): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cassette, null, 2) + "\n");
}

/** A fetch implementation replaying a cassette in strict order. Any request
 * that does not match the next interaction's method/url/body hash throws —
 * silent passes would let adapters drift from the recorded conversation. */
export function cassettePlaybackFetch(cassette: Cassette): typeof fetch {
  let cursor = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (cursor >= cassette.interactions.length) {
      throw new Error(`cassette exhausted: ${String(input)} — no recorded interaction #${cursor + 1}`);
    }
    const expected = cassette.interactions[cursor]!;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    const hash = sha256(body);
    const mismatches: string[] = [];
    if (method !== expected.request.method.toUpperCase()) mismatches.push(`method ${method} != ${expected.request.method}`);
    if (url !== expected.request.url) mismatches.push(`url ${url} != ${expected.request.url}`);
    if (hash !== expected.request.bodySha256) mismatches.push("request body differs from the recording");
    if (mismatches.length > 0) {
      throw new Error(
        `cassette mismatch at interaction #${cursor + 1}: ${mismatches.join("; ")}\n` +
          `The adapter's request drifted from the recording — re-record if intentional.`,
      );
    }
    cursor++;
    return new Response(expected.response.body, {
      status: expected.response.status,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
}

/** A fetch implementation proxying to the real endpoint while recording.
 * Secrets in the request body are redacted before storage; response bodies
 * are stored verbatim EXCEPT secret substrings (a provider echoing the key
 * back, however unlikely, must not persist it). */
export function cassetteRecordFetch(
  sink: { interactions: CassetteInteraction[] },
  secrets: readonly string[],
  inner: typeof fetch = fetch,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "POST").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    const res = await inner(input, init);
    const resBody = await res.clone().text();
    sink.interactions.push({
      request: { method, url, bodySha256: sha256(body), bodyRedacted: redactText(body, secrets) },
      response: { status: res.status, body: redactText(resBody, secrets) },
    });
    return res;
  }) as typeof fetch;
}
