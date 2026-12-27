// End-to-end wiring pin: a config whose activeProvider names a subscription
// family constructs a provider whose requests resolve credentials per call.
// If preset flattening ever drops activeProvider before construction, the
// resolver silently dies and long sessions return to dead-token retries —
// this test is the tripwire.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildSingleProvider } from "../src/sessionProviders.js";
import { saveChatGptCredential } from "../src/chatgptStore.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";

const DONE = ['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"];

function sseResponse(frames: string[]): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(enc.encode(frames[i]!));
        i++;
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("subscription resolver wiring at construction", () => {
  afterEach(() => vi.restoreAllMocks());

  it("activeProvider=openai with a stored bundle resolves the bundle token on the wire", async () => {
    const home = mkdtempSync(join(tmpdir(), "subwire-"));
    vi.stubEnv("CODEPILOT_CONFIG_HOME", home);
    saveChatGptCredential({
      access: "bundle-access-token",
      refresh: "r",
      expiresAt: Date.now() + 3_600_000,
      clientId: "c",
      scopes: [],
    });
    const seen: Array<string | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get("authorization") ?? undefined);
        return sseResponse(DONE);
      }),
    );
    try {
      const config = {
        provider: "openai",
        activeProvider: "openai",
        apiKey: "stale-static-key",
        model: "gpt-test",
      } as unknown as CodepilotConfig;
      const provider = buildSingleProvider(config);
      for await (const _ of provider.stream({
        model: "gpt-test",
        messages: [{ role: "user", content: "hi" }],
      } as Parameters<typeof provider.stream>[0]))
        void _ as StreamEvent;
      expect(seen).toEqual(["Bearer bundle-access-token"]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("without activeProvider the static key stands (no bundle resolution)", async () => {
    const home = mkdtempSync(join(tmpdir(), "subwire-"));
    vi.stubEnv("CODEPILOT_CONFIG_HOME", home);
    saveChatGptCredential({
      access: "bundle-access-token",
      refresh: "r",
      expiresAt: Date.now() + 3_600_000,
      clientId: "c",
      scopes: [],
    });
    const seen: Array<string | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get("authorization") ?? undefined);
        return sseResponse(DONE);
      }),
    );
    try {
      const config = {
        provider: "openai",
        apiKey: "plain-api-key",
        model: "gpt-test",
      } as unknown as CodepilotConfig;
      const provider = buildSingleProvider(config);
      for await (const _ of provider.stream({
        model: "gpt-test",
        messages: [{ role: "user", content: "hi" }],
      } as Parameters<typeof provider.stream>[0]))
        void _ as StreamEvent;
      // Flat configs without activeProvider are plain-key users even when a
      // bundle happens to exist — the subscription wiring must be opt-in by
      // preset identity, never inferred from key material.
      expect(seen).toEqual(["Bearer plain-api-key"]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
