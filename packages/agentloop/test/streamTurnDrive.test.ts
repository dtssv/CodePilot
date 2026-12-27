// streamProviderTurn direct-drive matrix: a scripted fake provider stream
// exercises the event-loop arms that full-agent integration only hits by
// timing accident — failover/model propagation, capability degradation,
// cost-bearing usage frames, thinking deltas.

import { describe, expect, it } from "vitest";

import { streamProviderTurn } from "../src/agent-run/streamTurn.js";

function fakeProvider(events: unknown[]) {
  return {
    name: "fake",
    defaultModel: "test-model",
    maxRetries: 0,
    stream: async function* () {
      for (const e of events) yield e;
    },
  };
}

function harness(events: unknown[]) {
  const emitted: Array<Record<string, unknown>> = [];
  const aux: Array<Record<string, unknown>> = [];
  const artifactBodies = new Map<string, string>();
  const params = {
    deps: {
      provider: fakeProvider(events),
      cwd: "/tmp",
      config: {},
      artifacts: {
        write: async (content: string | Uint8Array) => {
          const ref = `art_test_${artifactBodies.size}`;
          artifactBodies.set(ref, String(content));
          return ref;
        },
        read: async (ref: string) => artifactBodies.get(ref) ?? "",
        size: async (ref: string) => (artifactBodies.has(ref) ? artifactBodies.get(ref)!.length : null),
      },
    } as never,
    emit: async (e: never) => {
      emitted.push(e as never);
    },
    emitAux: async (e: never) => {
      aux.push(e as never);
    },
    providerMessages: [{ role: "user", content: "hi" }] as never,
    providerTools: [] as never,
    liveContext: "",
    lockToolsThisTurn: false,
    providerOnlyTrailingCount: 0,
    toolScheduler: null,
    state: {
      assistantText: [],
      assistantReasoning: [],
      sealedReasoning: [],
      toolCalls: [],
      totalUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      lastInputTokens: 0,
    } as never,
  };
  return { params: params as never, emitted, aux };
}

describe("streamProviderTurn scripted streams", () => {
  it("failover events propagate the serving model when present", async () => {
    const h = harness([
      {
        kind: "provider_failover",
        from: "anthropic",
        to: "openai",
        reason: "rate_limit",
        failureKind: "rate_limit",
        model: "gpt-5",
      },
      { kind: "text_delta", text: "hello" },
      { kind: "usage", usage: { input: 10, output: 2 } },
      { kind: "done", finishReason: "stop" },
    ]);
    const result = await streamProviderTurn("t1", h.params);
    const failover = h.aux.find((e) => e.type === "provider_failover");
    expect(failover).toMatchObject({ to: "openai", model: "gpt-5" });
    expect(result.error).toBeNull();
    expect(result.finishReason).toBe("stop");
  });

  it("failover without a model omits the field rather than writing undefined", async () => {
    const h = harness([
      {
        kind: "provider_failover",
        from: "anthropic",
        to: "openai",
        reason: "rate_limit",
      },
      { kind: "text_delta", text: "hi" },
      { kind: "done", finishReason: "stop" },
    ]);
    await streamProviderTurn("t2", h.params);
    const failover = h.aux.find((e) => e.type === "provider_failover");
    expect(failover).toBeDefined();
    expect("model" in (failover as object)).toBe(false);
  });

  it("capability degradation propagates capability detail and model", async () => {
    const h = harness([
      {
        kind: "provider_capability_degraded",
        capability: "images",
        detail: "dropped 1 image",
        model: "gpt-5",
      },
      { kind: "text_delta", text: "hi" },
      { kind: "done", finishReason: "stop" },
    ]);
    await streamProviderTurn("t3", h.params);
    const degraded = h.aux.find((e) => e.type === "provider_capability_degraded");
    expect(degraded).toMatchObject({
      capability: "images",
      detail: "dropped 1 image",
      model: "gpt-5",
    });
  });

  it("usage frames carrying costUSD surface the cost in the request accounting", async () => {
    const h = harness([
      { kind: "text_delta", text: "hi" },
      {
        kind: "usage",
        usage: {
          input: 100,
          output: 7,
          cacheRead: 40,
          cacheWrite: 5,
          costUSD: 0.0123,
        },
      },
      { kind: "done", finishReason: "stop" },
    ]);
    const result = await streamProviderTurn("t4", h.params);
    expect(result.usage).toMatchObject({ input: 100, output: 7 });
    expect((result.usage as { costUSD?: number }).costUSD).toBe(0.0123);
  });

  it("thinking deltas accumulate into reasoning without joining assistant text", async () => {
    const h = harness([
      { kind: "thinking_delta", text: "pondering" },
      { kind: "text_delta", text: "answer" },
      { kind: "done", finishReason: "stop" },
    ]);
    const result = await streamProviderTurn("t5", h.params);
    expect(result.error).toBeNull();
    const state = (
      h.params as {
        state: { assistantReasoning: string[]; assistantText: string[] };
      }
    ).state;
    expect(state.assistantReasoning.join("")).toContain("pondering");
    expect(state.assistantText.join("")).not.toContain("pondering");
  });
});
