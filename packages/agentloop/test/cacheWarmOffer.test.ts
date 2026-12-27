// Cache-warm offer guard matrix: the offer captures the turn's exact request
// for a cost-gated 1-token replay — but only on clean ends with a usage
// baseline, and the replay must cap output at one token so the warm costs
// essentially nothing while refreshing the provider's cached prefix.

import { describe, expect, it } from "vitest";

import { offerCacheWarm } from "../src/agent-run/cacheWarmController.js";

function fakeProvider(events: unknown[] = []) {
  const calls: Array<Record<string, unknown>> = [];
  return {
    provider: {
      name: "fake",
      defaultModel: "m",
      smallModel: "m",
      stream(opts: Record<string, unknown>) {
        calls.push(opts);
        return (async function* () {
          for (const e of events) yield e;
        })();
      },
    },
    calls,
  };
}

function makeArgs(overrides: Record<string, unknown> = {}) {
  const offers: Array<{
    prefixTokens: number;
    replay: (signal: AbortSignal) => Promise<void>;
  }> = [];
  const { provider, calls } = fakeProvider([
    { kind: "text_delta", messageId: "w", text: "x" },
    { kind: "done", finishReason: "stop" },
  ]);
  const deps = {
    provider,
    config: { maxTokens: 4096 },
    signal: new AbortController().signal,
    onWarmableRequest: (offer: never) => offers.push(offer),
    ...((overrides.deps as object) ?? {}),
  };
  const args = {
    deps,
    sawError: null,
    lastInputTokens: 5000,
    sendMessages: [],
    providerTools: [],
    liveContext: undefined,
    wrapUpTrailingUser: undefined,
    lockToolsThisTurn: false,
    ...overrides.rest,
  };
  return { args: args as never, offers, calls, deps };
}

describe("offerCacheWarm guards", () => {
  it("no-op when the session installed no hook", () => {
    const { args, offers, deps } = makeArgs();
    (deps as Record<string, unknown>).onWarmableRequest = undefined;
    offerCacheWarm(args);
    expect(offers).toEqual([]);
  });

  it("no-op when the turn errored — a failed shape must not be replayed", () => {
    const { args, offers } = makeArgs({ rest: { sawError: "boom" } as never });
    offerCacheWarm(args);
    expect(offers).toEqual([]);
  });

  it("no-op without a usage baseline — the cost gate needs prefixTokens", () => {
    const { args, offers } = makeArgs({
      rest: { lastInputTokens: 0 } as never,
    });
    offerCacheWarm(args);
    expect(offers).toEqual([]);
  });

  it("clean end offers the request with the observed prefix tokens", () => {
    const { args, offers } = makeArgs();
    offerCacheWarm(args);
    expect(offers).toHaveLength(1);
    expect(offers[0]!.prefixTokens).toBe(5000);
  });

  it("replay caps output at one token regardless of the turn config", async () => {
    const { args, offers, calls } = makeArgs();
    offerCacheWarm(args);
    await offers[0]!.replay(new AbortController().signal);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.maxTokens).toBe(1);
  });

  it("replay abort breaks the drain without consuming the rest", async () => {
    const infinite = {
      name: "fake",
      defaultModel: "m",
      smallModel: "m",
      stream() {
        return (async function* () {
          for (;;) yield { kind: "text_delta", messageId: "w", text: "x" };
        })();
      },
    };
    const offers: Array<{ replay: (signal: AbortSignal) => Promise<void> }> = [];
    const deps = {
      provider: infinite,
      config: { maxTokens: 4096 },
      signal: new AbortController().signal,
      onWarmableRequest: (offer: never) => offers.push(offer),
    };
    offerCacheWarm({
      deps,
      sawError: null,
      lastInputTokens: 100,
      sendMessages: [],
      providerTools: [],
      liveContext: undefined,
      wrapUpTrailingUser: undefined,
      lockToolsThisTurn: false,
    } as never);
    const ac = new AbortController();
    ac.abort();
    // Must terminate promptly rather than hanging on the infinite stream.
    await Promise.race([offers[0]!.replay(ac.signal), new Promise((_, rej) => setTimeout(() => rej(new Error("hang")), 2000))]);
  });
});
