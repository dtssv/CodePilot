import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/core";
import { initialState, reducer } from "../src/state/reducer.js";

describe("web background compaction diagnostics", () => {
  it("keeps actual compaction usage on the background status", () => {
    let state = initialState("/repo");
    const event = {
      type: "compaction_diagnostic",
      trigger: "precompute",
      phase: "summarize",
      implementation: "local-summary",
      reason: "background summary staged for reuse",
      background: true,
      state: "staged",
      tokensBefore: 120_000,
      tokensAfter: 30_000,
      durationMs: 4321,
      usage: { input: 120_000, output: 900, cacheRead: 20_000, costUSD: 0.0045 },
      model: "small",
      ts: 777,
    } as unknown as Event;
    state = reducer(state, { type: "event", event });
    expect(state.backgroundCompaction).toMatchObject({
      inFlight: false,
      state: "staged",
      usage: { input: 120_000, output: 900, cacheRead: 20_000, costUSD: 0.0045 },
      model: "small",
      at: 777,
    });

    const reopened = reducer(state, {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history: [event],
    });
    expect(reopened.backgroundCompaction).toBeUndefined();
  });
});
