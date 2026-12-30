import { afterEach, describe, expect, it, vi } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { cancelPrecompact, precomputeCompaction } from "../src/compaction/precompute.js";
import { CompactionState } from "../src/compactionState.js";
import { UsageState } from "../src/usageState.js";

function bigHistory(words = 80_000): Event[] {
  return [
    {
      type: "message",
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "word ".repeat(words) }],
    },
  ];
}

function makeHost(events: Event[]) {
  const compactionState = new CompactionState();
  const usageState = new UsageState();
  return {
    id: "idle-precompute-test",
    cwd: process.cwd(),
    disposed: false,
    model: "claude-sonnet-4",
    config: {
      provider: "openai",
      model: "claude-sonnet-4",
      contextWindow: 150_000,
      promptCache: { ttl: "1h" },
      autoCompact: true,
    },
    events,
    compactionState,
    usageState,
    precomputeFailures: 0,
    cancelController: null,
    hooks: { runPreCompact: async () => ({ action: "allow" }) },
  } as never;
}

describe("idle precompute scheduling", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("arms an idle timer below the soft trigger and clears it on cancel", async () => {
    const host = makeHost(bigHistory());
    await precomputeCompaction(host);
    expect((host as { compactionState: CompactionState }).compactionState.idleTimer()).not.toBeNull();
    cancelPrecompact(host);
    expect((host as { compactionState: CompactionState }).compactionState.idleTimer()).toBeNull();
  });

  it("drops the idle timer when history changed before it fires", async () => {
    vi.useFakeTimers();
    const events = bigHistory();
    const host = makeHost(events);
    await precomputeCompaction(host);
    const state = (host as { compactionState: CompactionState }).compactionState;
    expect(state.idleTimer()).not.toBeNull();
    events.push({
      type: "message",
      id: "u2",
      role: "user",
      content: [{ type: "text", text: "new message while idle" }],
    });
    await vi.advanceTimersByTimeAsync(1 * 60 * 60_000);
    expect(state.idleTimer()).toBeNull();
    expect(state.inFlight()).toBe(false);
  });
});
