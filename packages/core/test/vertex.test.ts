// Vertex Claude: URL/body/auth shape and ADC token resolution (fetch stubbed).

import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AnthropicProvider } from "@codepilot/providers/anthropic.js";
import { GeminiProvider } from "@codepilot/providers/gemini.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";
import {
  isVertexAnthropicBaseURL,
  isVertexGeminiBaseURL,
  resetVertexTokenCache,
  resolveVertexAccessToken,
} from "@codepilot/providers/vertexAuth.js";

const BASE = "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/anthropic/models";

function sseResponse(frames: string[]): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) controller.enqueue(enc.encode(frames[i++]!));
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const MINIMAL_STREAM = [
  frame("message_start", { type: "message_start", message: { usage: { input_tokens: 3 } } }),
  frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
  frame("content_block_stop", { type: "content_block_stop", index: 0 }),
  frame("message_delta", { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } }),
  frame("message_stop", { type: "message_stop" }),
];

async function drain(stream: AsyncIterable<StreamEvent>): Promise<void> {
  for await (const _ of stream) { /* drain */ }
}

describe("Vertex Claude provider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetVertexTokenCache();
  });

  it("detects the Anthropic publisher endpoint", () => {
    expect(isVertexAnthropicBaseURL(BASE)).toBe(true);
    expect(isVertexAnthropicBaseURL("https://api.anthropic.com")).toBe(false);
    expect(
      isVertexGeminiBaseURL(
        "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models",
      ),
    ).toBe(true);
  });

  it("routes Gemini to the Vertex generateContent endpoint", async () => {
    vi.stubEnv("GOOGLE_VERTEX_ACCESS_TOKEN", "tok-456");
    const geminiBase =
      "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models";
    let url = "";
    let headers: Record<string, string> = {};
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      url = input;
      headers = init.headers as Record<string, string>;
      return sseResponse([
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`,
      ]);
    });
    const provider = new GeminiProvider({ baseURL: geminiBase });
    const events: StreamEvent[] = [];
    for await (const e of provider.stream({
      model: "google/gemini-2.5-pro",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })) events.push(e);
    expect(url).toBe(`${geminiBase}/gemini-2.5-pro:streamGenerateContent?alt=sse`);
    expect(headers.authorization).toBe("Bearer tok-456");
    expect(url).not.toContain("key=");
    expect(events.some((e) => e.kind === "text_delta" && e.text === "ok")).toBe(true);
  });

  it("uses the Vertex URL, body version and OAuth header", async () => {
    vi.stubEnv("GOOGLE_VERTEX_ACCESS_TOKEN", "tok-123");
    let url = "";
    let body: Record<string, unknown> = {};
    let headers: Record<string, string> = {};
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      url = input;
      body = JSON.parse(init.body as string);
      headers = init.headers as Record<string, string>;
      return sseResponse(MINIMAL_STREAM);
    });
    const provider = new AnthropicProvider({ baseURL: BASE });
    await drain(
      provider.stream({
        model: "claude-sonnet-4-5@20250929",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(url).toBe(`${BASE}/claude-sonnet-4-5@20250929:streamRawPredict`);
    expect(body.model).toBeUndefined();
    expect(body.anthropic_version).toBe("vertex-2023-10-16");
    expect(headers.authorization).toBe("Bearer tok-123");
    expect(headers["x-api-key"]).toBeUndefined();
  });

  it("exchanges a service-account JWT for an access token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vertex-sa-"));
    const file = join(dir, "adc.json");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(
      file,
      JSON.stringify({
        type: "service_account",
        client_email: "svc@example.iam.gserviceaccount.com",
        private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      }),
    );
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", file);
    let body = "";
    vi.stubGlobal("fetch", async (_input: string, init: RequestInit) => {
      body = String(init.body);
      return new Response(JSON.stringify({ access_token: "sa-token", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    try {
      await expect(resolveVertexAccessToken()).resolves.toBe("sa-token");
      expect(body).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer");
      expect(body).toContain("assertion=");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exchanges ADC authorized-user credentials and caches the token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vertex-adc-"));
    const file = join(dir, "adc.json");
    writeFileSync(
      file,
      JSON.stringify({
        type: "authorized_user",
        client_id: "cid",
        client_secret: "secret",
        refresh_token: "refresh",
      }),
    );
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", file);
    let calls = 0;
    vi.stubGlobal("fetch", async (_input: string, init: RequestInit) => {
      calls++;
      expect(String(init.body)).toContain("grant_type=refresh_token");
      expect(String(init.body)).toContain("refresh_token=refresh");
      return new Response(JSON.stringify({ access_token: "adc-token", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    try {
      await expect(resolveVertexAccessToken()).resolves.toBe("adc-token");
      await expect(resolveVertexAccessToken()).resolves.toBe("adc-token");
      expect(calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
