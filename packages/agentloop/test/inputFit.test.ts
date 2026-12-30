// Input-side output fitting is the last physical guard after transcript
// shrinking: fixed overhead and tokenizer mismatch must not leave a response
// ceiling larger than the context window can actually hold, and a request
// that cannot afford a usable reply is refused before the wire.

import { describe, expect, it } from "vitest";
import { streamOnce } from "../src/streamOnce.js";
import type { ChatProvider, ProviderMessage, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { classifyProviderFailure } from "@codepilot/contracts/provider.js";
import type { AgentDeps } from "../src/agent.js";

function captureProvider(): {
  provider: ChatProvider;
  received: () => StreamChatOptions | undefined;
} {
  let received: StreamChatOptions | undefined;
  const provider = {
    name: "capture",
    defaultModel: "m",
    smallModel: "m",
    // biome-ignore lint/correctness/useYield: mock provider only captures the request
    async *stream(opts: StreamChatOptions) {
      received = opts;
    },
  } as unknown as ChatProvider;
  return { provider, received: () => received };
}

async function drain(it: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of it) void _;
}

function depsFor(contextWindow: number, config: Record<string, unknown> = {}): AgentDeps {
  return {
    cwd: "/tmp/input-fit-test",
    config: { model: "m", contextWindow, ...config },
  } as unknown as AgentDeps;
}

function userMessage(text: string): ProviderMessage[] {
  return [{ role: "user", content: [{ type: "text", text }] }];
}

describe("input-side output fitting", () => {
  it("reduces a configured output ceiling when the input leaves less room", async () => {
    const { provider, received } = captureProvider();
    // Small enough to trim maxTokens below the configured cap, still leaving a
    // usable output budget (context 2,500 minus a short prompt and its margin).
    await drain(streamOnce(provider, depsFor(2_500, { maxTokens: 8_192 }), userMessage("hello"), [], "x"));
    const req = received();
    expect(req?.inputFit).toMatchObject({
      contextWindow: 2_500,
      requestedMaxTokens: 8_192,
      maxTokensFittedToInput: true,
    });
    expect(req?.maxTokens).toBeGreaterThanOrEqual(1_024);
    expect(req?.inputFit?.effectiveMaxTokens).toBe(req?.maxTokens);
    expect(req?.inputFit?.reasons).toContain("max_tokens_fitted_to_remaining_context");
    expect(req?.inputFit?.reasons).not.toContain("input_exhausts_context_window");
  });

  it("refuses to send when the input leaves no usable output budget", async () => {
    const { provider, received } = captureProvider();
    const error = await drain(
      streamOnce(provider, depsFor(200, { maxTokens: 8_192 }), userMessage("a long enough prompt to exceed this deliberately tiny window"), [], "x"),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/context length/i);
    expect(classifyProviderFailure((error as Error).message)).toBe("context_overflow");
    expect(received()).toBeUndefined();
  });

  it("does not send a degenerate one-token ceiling when the safety margin eats the remainder", async () => {
    const { provider, received } = captureProvider();
    // Plenty of room for the prompt alone, but input + 10% safety margin leaves
    // less than the minimum usable completion allowance.
    const error = await drain(streamOnce(provider, depsFor(1_200, { maxTokens: 8_192 }), userMessage("hello"), [], "x")).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/context length/i);
    expect(received()).toBeUndefined();
  });

  it("leaves an ample configured output ceiling unchanged while recording the fit inputs", async () => {
    const { provider, received } = captureProvider();
    await drain(streamOnce(provider, depsFor(200_000, { maxTokens: 8_192 }), userMessage("hi"), [], "x"));
    const req = received();
    expect(req?.maxTokens).toBe(8_192);
    expect(req?.inputFit).toMatchObject({
      contextWindow: 200_000,
      requestedMaxTokens: 8_192,
      effectiveMaxTokens: 8_192,
      maxTokensFittedToInput: false,
    });
  });

  it("fits a model hard cap without requiring an explicit caller maxTokens", async () => {
    const { provider, received } = captureProvider();
    const deps = depsFor(300);
    deps.providerCall = {
      purpose: "primary",
      adapter: provider,
      model: "m",
      wireModel: "m",
      contextWindow: 300,
      defaults: { maxOutputTokens: 8_192 },
      headers: {},
    } as AgentDeps["providerCall"];
    const error = await drain(streamOnce(provider, deps, userMessage("x".repeat(400)), [], "x")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/context length/i);
    expect(received()).toBeUndefined();
  });

  it("honors an intentional small caller ceiling when it fits", async () => {
    const { provider, received } = captureProvider();
    await drain(streamOnce(provider, depsFor(4_000, { maxTokens: 256 }), userMessage("go"), [], "x"));
    const req = received();
    expect(req?.maxTokens).toBe(256);
    expect(req?.inputFit?.reasons ?? []).not.toContain("input_exhausts_context_window");
  });

  it("does not invent an output ceiling when neither caller nor model metadata provides one", async () => {
    const { provider, received } = captureProvider();
    await drain(streamOnce(provider, depsFor(200), userMessage("hello"), [], "x"));
    const req = received();
    expect(req?.maxTokens).toBeUndefined();
    expect(req?.inputFit).toBeUndefined();
  });
});
