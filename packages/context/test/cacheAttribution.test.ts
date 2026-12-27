// Cache-miss attribution state machine: miss detection thresholds, the
// physical-priority cause ordering, and the no-alarm paths (cold start,
// warm cache, sub-floor inputs).

import { CacheAttributionTracker, serializeSentPrefix } from "@codepilot/context/cacheAttribution.js";
import { describe, expect, it } from "vitest";

const TTL = 5 * 60 * 1000;
const tools = [{ name: "bash", description: "run", inputSchema: { type: "object" } }];
const system = "static system prompt";
const messages = [{ role: "user", content: [{ type: "text", text: "hello" }] }];
const prefix = serializeSentPrefix({ tools, system, messages });

function turn(overrides: Partial<Parameters<CacheAttributionTracker["recordTurn"]>[0]> = {}) {
  return {
    usage: {
      input: 8000,
      cacheRead: 0,
      cacheWrite: 0,
      ...(overrides.usage ?? {}),
    },
    compactedSinceLastTurn: false,
    turnGapMs: 10_000,
    providerKey: "anthropic/claude-x",
    sentPrefix: prefix,
    ...overrides,
  };
}

describe("CacheAttributionTracker", () => {
  it("first turn is cold by definition — no miss alarm", () => {
    const t = new CacheAttributionTracker(TTL);
    const r = t.recordTurn(turn());
    expect(r.miss).toBe(false);
    expect(r.detail).toContain("cold");
    expect(r.cause).toBe("cold_start");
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
    const r = t.recordTurn(
      turn({
        usage: { input: 4000, cacheRead: 100, cacheWrite: 3000 },
        compactedSinceLastTurn: true,
      }),
    );
    expect(r.miss).toBe(true);
    expect(r.cause).toBe("compaction");
  });

  it("miss turn with the re-billed bulk in cacheWrite still clears the cacheable floor", () => {
    // Anthropic miss shape: nothing hit cache, so the prompt is re-billed as
    // cacheWrite while `input` collapses to the uncached remainder. An
    // input-only floor would exempt exactly the misses worth attributing.
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(
      turn({
        usage: { input: 300, cacheRead: 50, cacheWrite: 7000 },
        turnGapMs: TTL + 1000,
      }),
    );
    expect(r.miss).toBe(true);
    expect(r.cause).toBe("idle_expiry");
  });

  it("provider switch outranks compaction", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(
      turn({
        usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 },
        providerKey: "openai/gpt-x",
        compactedSinceLastTurn: true,
      }),
    );
    expect(r.cause).toBe("model_switch");
  });

  it("system prompt drift is attributed from sent bytes", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(
      turn({
        usage: { input: 8000, cacheRead: 200, cacheWrite: 6000 },
        sentPrefix: serializeSentPrefix({
          tools,
          system: "static system prompt CHANGED",
          messages,
        }),
      }),
    );
    expect(r.cause).toBe("system");
    expect(r.offset).toBeGreaterThanOrEqual(prefix.toolsEnd);
  });

  it("tool drift attributed; first changed byte wins when both move", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(
      turn({
        usage: { input: 8000, cacheRead: 200, cacheWrite: 6000 },
        sentPrefix: serializeSentPrefix({
          tools: [
            {
              name: "bash",
              description: "run differently",
              inputSchema: { type: "object" },
            },
          ],
          system,
          messages,
        }),
      }),
    );
    expect(r.cause).toBe("tools");

    const t2 = new CacheAttributionTracker(TTL);
    t2.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r2 = t2.recordTurn(
      turn({
        usage: { input: 8000, cacheRead: 200, cacheWrite: 6000 },
        sentPrefix: serializeSentPrefix({
          tools: [
            {
              name: "bash",
              description: "run differently",
              inputSchema: { type: "object" },
            },
          ],
          system: "static system prompt CHANGED",
          messages,
        }),
      }),
    );
    expect(r2.cause).toBe("tools");
  });

  it("history rewrite is attributed from sent bytes", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(
      turn({
        usage: { input: 8000, cacheRead: 200, cacheWrite: 6000 },
        sentPrefix: serializeSentPrefix({
          tools,
          system,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "hello rewritten" }],
            },
          ],
        }),
      }),
    );
    expect(r.cause).toBe("history");
    expect(r.offset).toBeGreaterThanOrEqual(prefix.systemEnd);
  });

  it("append-only history is not a prefix break", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(
      turn({
        usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
        sentPrefix: serializeSentPrefix({
          tools,
          system,
          messages: [...messages, { role: "assistant", content: [{ type: "text", text: "hi" }] }],
        }),
      }),
    );
    expect(r.cause).toBe("unknown");
  });

  it("long gap with no drift → ttl eviction", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(
      turn({
        usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
        turnGapMs: TTL + 60_000,
      }),
    );
    expect(r.cause).toBe("idle_expiry");
  });

  it("miss inside TTL with no drift → unknown (the investigate-me case)", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(turn({ usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 } }));
    const r = t.recordTurn(turn({ usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 } }));
    expect(r.miss).toBe(true);
    expect(r.cause).toBe("unknown");
    expect(r.detail).toContain("investigate");
  });

  it("missing sent prefixes disable those causes without hiding the miss", () => {
    const t = new CacheAttributionTracker(TTL);
    t.recordTurn(
      turn({
        usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 },
        sentPrefix: undefined,
      }),
    );
    const r = t.recordTurn(
      turn({
        usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
        sentPrefix: undefined,
      }),
    );
    expect(r.miss).toBe(true);
    expect(r.cause).toBe("unknown");
  });
});
