// Request-time credential resolution: an OAuth subscription token rotates
// mid-session (they live roughly an hour; sessions run for days). A provider
// wired with a resolver must pick up the fresh token on the NEXT stream call
// without being reconstructed — a construction-time snapshot would retry the
// dead token for hours. The static key remains the fallback when the resolver
// has nothing fresher.

import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAIProvider } from "../src/openai.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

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

async function drain(stream: AsyncIterable<StreamEvent>): Promise<void> {
  for await (const _ of stream) void _;
}

function bearerOf(_input: RequestInfo | URL, init?: RequestInit): string | undefined {
  const h = new Headers(init?.headers);
  return h.get("authorization") ?? undefined;
}

const minimalOpts = {
  model: "m",
  messages: [{ role: "user" as const, content: "hi" }],
};

describe("request-time credential resolution", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a rotated token is picked up on the next call without reconstructing the provider", async () => {
    let currentToken = "token-A";
    const seen: Array<string | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(bearerOf(input, init));
        return sseResponse(DONE);
      }),
    );

    const provider = new OpenAIProvider({
      apiKey: "token-A",
      resolveApiKey: async () => currentToken,
    });
    await drain(provider.stream(minimalOpts));
    currentToken = "token-B";
    await drain(provider.stream(minimalOpts));

    expect(seen).toEqual(["Bearer token-A", "Bearer token-B"]);
  });

  it("resolver returning undefined falls back to the static key", async () => {
    const seen: Array<string | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(bearerOf(input, init));
        return sseResponse(DONE);
      }),
    );

    const provider = new OpenAIProvider({
      apiKey: "static-key",
      resolveApiKey: async () => undefined,
    });
    await drain(provider.stream(minimalOpts));
    expect(seen).toEqual(["Bearer static-key"]);
  });

  it("resolver failure degrades to the static key rather than failing the call", async () => {
    const seen: Array<string | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(bearerOf(input, init));
        return sseResponse(DONE);
      }),
    );

    const provider = new OpenAIProvider({
      apiKey: "static-key",
      resolveApiKey: async () => {
        throw new Error("store unreadable");
      },
    });
    await drain(provider.stream(minimalOpts));
    expect(seen).toEqual(["Bearer static-key"]);
  });

  it("resolution happens once per stream call, not per retry", async () => {
    let resolutions = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => sseResponse(DONE)),
    );
    const provider = new OpenAIProvider({
      apiKey: "k",
      resolveApiKey: async () => {
        resolutions++;
        return "tok";
      },
    });
    await drain(provider.stream(minimalOpts));
    expect(resolutions).toBe(1);
  });
});
