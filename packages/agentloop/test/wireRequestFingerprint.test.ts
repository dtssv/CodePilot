// The runtime request fingerprint must capture the EXACT object crossing the
// wire — not any upstream precursor — or replay verification compares a
// fiction. These tests pin object identity between the witness callback and
// the provider's stream() input, plus fingerprint determinism/sensitivity.

import { describe, expect, it } from "vitest";
import { streamOnce } from "../src/streamOnce.js";
import { fingerprintProviderCalls } from "@codepilot/providers/requestFingerprint.js";
import type { ChatProvider, ProviderMessage, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "../src/agent.js";

function captureProvider(): {
  provider: ChatProvider;
  received: () => StreamChatOptions | undefined;
} {
  let received: StreamChatOptions | undefined;
  const provider = {
    defaultModel: "m",
    smallModel: "m",
    // biome-ignore lint/correctness/useYield: mock provider only captures the request
    async *stream(opts: StreamChatOptions) {
      received = opts;
    },
  } as unknown as ChatProvider;
  return { provider, received: () => received };
}

const deps = {
  cwd: "/tmp/fp-test-cwd",
  config: { model: "m" },
  systemPrompt: {
    staticPrefix: "static",
    stableContext: "<env>ctx</env>",
    volatileSuffix: "now: t",
    full: "",
  },
} as unknown as AgentDeps;

async function drain(it: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of it) void _;
}

function userMessage(text: string): ProviderMessage[] {
  return [{ role: "user", content: [{ type: "text", text }] }];
}

describe("wire request witness", () => {
  it("witness receives the identical object the provider streams", async () => {
    const { provider, received } = captureProvider();
    let witnessed: StreamChatOptions | undefined;
    await drain(
      streamOnce(provider, deps, userMessage("hi"), [], "x", {
        onWireRequest: (opts) => {
          witnessed = opts;
        },
      }),
    );
    expect(witnessed).toBeDefined();
    expect(received()).toBeDefined();
    // Identity, not just equality: any post-witness mutation would corrupt
    // both — the fingerprint is provably of the object actually consumed.
    expect(witnessed).toBe(received());
  });

  it("witness fires exactly once per stream initiation", async () => {
    const { provider } = captureProvider();
    let count = 0;
    await drain(
      streamOnce(provider, deps, userMessage("hi"), [], "x", {
        onWireRequest: () => count++,
      }),
    );
    expect(count).toBe(1);
  });

  it("fingerprint of the witnessed request is deterministic and input-sensitive", async () => {
    async function fpOf(text: string): Promise<string> {
      const { provider } = captureProvider();
      let fp: string | undefined;
      await drain(
        streamOnce(provider, deps, userMessage(text), [], "x", {
          onWireRequest: (opts) => {
            fp = fingerprintProviderCalls([opts], "/tmp/fp-test-cwd")[0];
          },
        }),
      );
      return fp!;
    }
    const a1 = await fpOf("same input");
    const a2 = await fpOf("same input");
    const b = await fpOf("different input");
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).toMatch(/^[0-9a-f]{16}$/);
  });

  it("input-fit diagnostics do not rewrite the provider-input fingerprint", async () => {
    async function fpWithWindow(contextWindow: number): Promise<string> {
      const { provider } = captureProvider();
      let fp: string | undefined;
      const localDeps = {
        ...deps,
        config: { model: "m", maxTokens: 8_192, contextWindow },
      } as unknown as AgentDeps;
      await drain(
        streamOnce(provider, localDeps, userMessage("hi"), [], "x", {
          onWireRequest: (opts) => {
            expect(opts.inputFit).toBeDefined();
            fp = fingerprintProviderCalls([opts], "/tmp/fp-test-cwd")[0];
          },
        }),
      );
      return fp!;
    }
    expect(await fpWithWindow(200_000)).toBe(await fpWithWindow(100_000));
  });

  it("volatile wall-clock content normalizes away — same logical input, different timestamps", async () => {
    function depsWithNow(now: string): AgentDeps {
      return {
        ...deps,
        systemPrompt: {
          ...deps.systemPrompt!,
          volatileSuffix: `now: ${now}`,
          full: "",
        },
      } as unknown as AgentDeps;
    }
    async function fpAt(now: string): Promise<string> {
      const { provider } = captureProvider();
      let fp: string | undefined;
      await drain(
        streamOnce(provider, depsWithNow(now), userMessage("hi"), [], "x", {
          onWireRequest: (opts) => {
            fp = fingerprintProviderCalls([opts], "/tmp/fp-test-cwd")[0];
          },
        }),
      );
      return fp!;
    }
    // ISO timestamps embedded in runtime context are volatile noise — replay
    // at a different wall-clock time must still verify.
    expect(await fpAt("2026-01-01T00:00:00Z")).toBe(await fpAt("2026-12-31T23:59:59Z"));
  });
});
