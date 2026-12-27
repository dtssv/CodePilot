import { describe, expect, it } from "vitest";
import { ModelCapabilitiesSchema } from "@codepilot/providers/schemaModels.js";
import { resolveModelCapabilities } from "@codepilot/providers/providerCatalog.js";
import { streamWithBodyRetry } from "../src/streamRetry.js";
import { withProviderCapabilities } from "@codepilot/providers/capabilities.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";

describe("model retry budget capabilities", () => {
  it("accepts a typed retry budget policy", () => {
    const parsed = ModelCapabilitiesSchema.parse({
      contextWindow: 100_000,
      modalities: ["text"],
      retryBudget: {
        streamAttempts: 8,
        unreachableRetries: 20,
        timeoutRetries: 2,
      },
    });
    expect(parsed.retryBudget).toEqual({
      streamAttempts: 8,
      unreachableRetries: 20,
      timeoutRetries: 2,
    });
  });

  it("preserves the configured retry budget when catalog capabilities are refreshed", () => {
    const resolved = resolveModelCapabilities("model-x", undefined, {
      contextWindow: 100_000,
      modalities: ["text"],
      retryBudget: { streamAttempts: 8 },
    });
    expect(resolved.retryBudget).toEqual({ streamAttempts: 8 });
  });
});

async function drain(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function failingConsume(message: string): (res: Response) => AsyncIterable<StreamEvent> {
  // An async iterable whose first next() rejects — the consumer produced
  // nothing, which is exactly the pre-first-event retry window under test.
  return () => ({
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<StreamEvent>> {
          return Promise.reject(new Error(message));
        },
      };
    },
  });
}

const fakeOkResponse = () => new Response("data: [DONE]\n\n", { status: 200 });

describe("model auto-compact scope capabilities", () => {
  it("accepts a typed auto-compact scope", () => {
    const parsed = ModelCapabilitiesSchema.parse({
      contextWindow: 100_000,
      modalities: ["text"],
      autoCompactScope: { triggerTokens: 50_000 },
    });
    expect(parsed.autoCompactScope).toEqual({ triggerTokens: 50_000 });
  });

  it("preserves the configured scope when catalog capabilities are refreshed", () => {
    const resolved = resolveModelCapabilities("model-x", undefined, {
      contextWindow: 100_000,
      modalities: ["text"],
      autoCompactScope: { triggerTokens: 50_000 },
    });
    expect(resolved.autoCompactScope).toEqual({ triggerTokens: 50_000 });
  });
});

describe("model instructions ref capability", () => {
  it("accepts an instructions template reference", () => {
    const parsed = ModelCapabilitiesSchema.parse({
      contextWindow: 100_000,
      modalities: ["text"],
      instructionsRef: "concise-reasoner",
    });
    expect(parsed.instructionsRef).toBe("concise-reasoner");
  });

  it("preserves the configured ref when catalog capabilities are refreshed", () => {
    const resolved = resolveModelCapabilities("model-x", undefined, {
      contextWindow: 100_000,
      modalities: ["text"],
      instructionsRef: "concise-reasoner",
    });
    expect(resolved.instructionsRef).toBe("concise-reasoner");
  });
});

describe("streamWithBodyRetry segmented budget overrides", () => {
  it("timeoutRetries: 0 surfaces the first timeout-classified failure without retrying", async () => {
    let fetches = 0;
    const events = await drain(
      streamWithBodyRetry(
        () => {
          fetches += 1;
          return Promise.resolve(fakeOkResponse());
        },
        failingConsume("request timed out"),
        {
          label: "test",
          isTransient: () => true,
          timeoutMaxRetries: 0,
        },
      ),
    );
    expect(fetches).toBe(1);
    expect(events.at(-1)).toMatchObject({ kind: "error" });
  });

  it("unreachableMaxRetries: 0 surfaces the first unreachable failure without consuming general attempts", async () => {
    let fetches = 0;
    const events = await drain(
      streamWithBodyRetry(
        () => {
          fetches += 1;
          return Promise.resolve(fakeOkResponse());
        },
        failingConsume("ENOTFOUND dns failure"),
        {
          label: "test",
          isTransient: () => true,
          unreachableMaxRetries: 0,
        },
      ),
    );
    expect(fetches).toBe(1);
    expect(events.at(-1)).toMatchObject({ kind: "error" });
  });

  it("timeoutRetries: 1 permits exactly one timeout retry before surfacing", async () => {
    let fetches = 0;
    const events = await drain(
      streamWithBodyRetry(
        () => {
          fetches += 1;
          return Promise.resolve(fakeOkResponse());
        },
        failingConsume("ETIMEDOUT connecting"),
        {
          label: "test",
          isTransient: () => true,
          timeoutMaxRetries: 1,
        },
      ),
    );
    expect(fetches).toBe(2);
    expect(events.at(-1)).toMatchObject({ kind: "error" });
  }, 15_000);
});

describe("withProviderCapabilities retry budget injection", () => {
  function stubProvider(captured: { opts?: StreamChatOptions }): ChatProvider {
    return {
      name: "stub",
      defaultModel: "model-x",
      maxRetries: 5,
      async *stream(opts) {
        captured.opts = opts;
        yield { kind: "text", text: "ok" } as StreamEvent;
      },
    } as unknown as ChatProvider;
  }

  it("injects the model retry budget into stream opts when the caller did not set one", async () => {
    const captured: { opts?: StreamChatOptions } = {};
    const wrapped = withProviderCapabilities(stubProvider(captured), {
      provider: "stub",
      providers: {
        stub: {
          modelCapabilities: {
            "model-x": {
              contextWindow: 100_000,
              modalities: ["text"],
              retryBudget: { streamAttempts: 9, timeoutRetries: 1 },
            },
          },
        },
      },
    } as never);
    await drain(wrapped.stream({ model: "model-x", messages: [] }));
    expect(captured.opts?.retryBudget).toEqual({
      streamAttempts: 9,
      timeoutRetries: 1,
    });
  });

  it("caller-explicit retryBudget wins over the model declaration", async () => {
    const captured: { opts?: StreamChatOptions } = {};
    const wrapped = withProviderCapabilities(stubProvider(captured), {
      provider: "stub",
      providers: {
        stub: {
          modelCapabilities: {
            "model-x": {
              contextWindow: 100_000,
              modalities: ["text"],
              retryBudget: { streamAttempts: 9 },
            },
          },
        },
      },
    } as never);
    await drain(
      wrapped.stream({
        model: "model-x",
        messages: [],
        retryBudget: { streamAttempts: 2 },
      }),
    );
    expect(captured.opts?.retryBudget).toEqual({ streamAttempts: 2 });
  });
});
