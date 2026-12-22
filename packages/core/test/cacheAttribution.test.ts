// Cache-miss attribution state machine: miss detection thresholds, the
// physical-priority cause ordering, and the no-alarm paths (cold start,
// warm cache, sub-floor inputs).

import { describe, expect, it } from "vitest";
import { CacheAttributionTracker } from "@codepilot/agentloop/cacheAttribution.js";

const TTL = 5 * 60 * 1000;

function turn(overrides: Partial<Parameters<CacheAttributionTracker["recordTurn"]>[0]> = {}) {
  return {
    usage: { input: 8000, cacheRead: 0, cacheWrite: 0, ...(overrides.usage ?? {}) },
    compactedSinceLastTurn: false,
    turnGapMs: 10_000,
    providerKey: "anthropic/claude-x",
    systemHash: "sys1",
    toolsHash: "tools1",
    ...overrides,
  };
}

describe("CacheAttributionTracker", () => {
  it("first turn is cold by definition — no miss alarm", () => {
    const t = new CacheAttributionTracker(TTL);
    const r = t.recordTurn(turn());
    expect(r.miss).toBe(false);
    expect(r.detail).toContain("cold");
  });

  it("warm cache hit → no miss", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(turn({ usage: { input: 9000, cacheRead: 5500, cacheWrite: 500 } }));
    expect(r.miss).toBe(false);
    expect(r.detail).toContain("warm");
  });

  it("nothing written previously → hit expectation does not apply", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 800, cacheRead: 0, cacheWrite: 0 } }));
    const r = t.recordTurn(turn({ usage: { input: 900, cacheRead: 0, cacheWrite: 0 } }));
    expect(r.miss).toBe(false);
  });

  it("compaction since last turn → cause compaction", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(turn({
      usage: { input: 4000, cacheRead: 100, cacheWrite: 3000 },
      compactedSinceLastTurn: true,
    }));
    expect(r.miss).toBe(true);
    expect(r.cause).toBe("compaction");
  });

  it("miss turn with the re-billed bulk in cacheWrite still clears the cacheable floor", () => {
    // Anthropic miss shape: nothing hit cache, so the prompt is re-billed as
    // cacheWrite while `input` collapses to the uncached remainder. An
    // input-only floor would exempt exactly the misses worth attributing.
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(turn({
      usage: { input: 300, cacheRead: 50, cacheWrite: 7000 },
      turnGapMs: TTL + 1000,
    }));
    expect(r.miss).toBe(true);
    expect(r.cause).toBe("ttl");
  });

  it("provider switch outranks compaction", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(turn({
      usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 },
      providerKey: "openai/gpt-x",
      compactedSinceLastTurn: true,
    }));
    expect(r.cause).toBe("provider");
  });

  it("system prompt drift is attributed when hashes are present", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(turn({
      usage: { input: 8000, cacheRead: 200, cacheWrite: 6000 },
      systemHash: "sys2",
    }));
    expect(r.cause).toBe("system");
  });

  it("tool drift attributed; system outranks tools", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(turn({
      usage: { input: 8000, cacheRead: 200, cacheWrite: 6000 },
      toolsHash: "tools2",
    }));
    expect(r.cause).toBe("tools");

    const t2 = new CacheAttributionTracker(TTL);
    t2.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r2 = t2.recordTurn(turn({
      usage: { input: 8000, cacheRead: 200, cacheWrite: 6000 },
      systemHash: "sys2",
      toolsHash: "tools2",
    }));
    expect(r2.cause).toBe("system");
  });

  it("long gap with no drift → ttl eviction", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(turn({
      usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
      turnGapMs: TTL + 60_000,
    }));
    expect(r.cause).toBe("ttl");
  });

  it("miss inside TTL with no drift → unexplained (the investigate-me case)", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(turn({ usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 } }));
    expect(r.miss).toBe(true);
    expect(r.cause).toBe("unexplained");
    expect(r.detail).toContain("investigate");
  });

  it("missing hashes disable those causes without hiding the miss", () => {
    const t = new CacheAttributionTracker(TTL);
    const noHashes = { systemHash: undefined, toolsHash: undefined };
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 }, ...noHashes }));
    const r = t.recordTurn(turn({ usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 }, ...noHashes }));
    // No hashes → cannot attribute system/tools → unexplained, but still flagged.
    expect(r.miss).toBe(true);
    expect(r.cause).toBe("unexplained");
  });
});
