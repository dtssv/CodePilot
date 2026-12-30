import { describe, expect, it } from "vitest";
import { initialState, reducer } from "../src/ui/state.js";

function baseState() {
  return initialState({
    sessionId: "s1",
    cwd: "/tmp/proj",
    model: "mock",
    permissionMode: "ask",
    agentMode: "agent",
  });
}

describe("TUI background compaction diagnostics", () => {
  it("tracks transient background summary status and usage", () => {
    let state = baseState();
    state = reducer(state, {
      type: "event",
      event: {
        type: "compaction_diagnostic",
        trigger: "precompute",
        phase: "summarize",
        implementation: "local-summary",
        reason: "background summary started",
        background: true,
        state: "started",
        ts: 1000,
      } as never,
    });
    expect(state.backgroundCompaction).toMatchObject({
      inFlight: true,
      state: "started",
      reason: "background summary started",
      at: 1000,
    });

    state = reducer(state, {
      type: "event",
      event: {
        type: "compaction_diagnostic",
        trigger: "precompute",
        phase: "summarize",
        implementation: "local-summary",
        reason: "background summary staged for reuse",
        background: true,
        state: "staged",
        durationMs: 1234,
        usage: { input: 900, output: 120, costUSD: 0.0007 },
        model: "small",
        ts: 2000,
      } as never,
    });
    expect(state.backgroundCompaction).toMatchObject({
      inFlight: false,
      state: "staged",
      durationMs: 1234,
      usage: { input: 900, output: 120, costUSD: 0.0007 },
      model: "small",
    });
  });

  it("ignores replayed diagnostics and clears status on clear", () => {
    let state = baseState();
    state = reducer(state, {
      type: "event",
      event: {
        type: "compaction_diagnostic",
        trigger: "precompute",
        phase: "summarize",
        implementation: "local-summary",
        reason: "background summary staged for reuse",
        background: true,
        state: "staged",
      } as never,
    });
    const before = state.backgroundCompaction;
    state = reducer(state, {
      type: "events",
      replay: true,
      events: [
        {
          type: "compaction_diagnostic",
          trigger: "precompute",
          phase: "summarize",
          implementation: "local-summary",
          reason: "historical",
          background: true,
          state: "failed",
        } as never,
      ],
    });
    expect(state.backgroundCompaction).toEqual(before);
    state = reducer(state, { type: "clear" });
    expect(state.backgroundCompaction).toBeUndefined();
  });
});
