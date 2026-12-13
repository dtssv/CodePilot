// Session-wire attribution: WeakMap host keying, compaction flag arming and
// consumption, hash-based drift detection end to end through the wire seam.

import { describe, expect, it } from "vitest";
import {
  noteCompactionForCacheAttribution,
  recordTurnForCacheAttribution,
} from "../src/session/cacheAttributionWire.js";

function feed(host: object, overrides: Record<string, unknown> = {}) {
  return recordTurnForCacheAttribution(host, {
    usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 },
    providerKey: "anthropic/claude-x",
    systemPromptText: "system v1",
    toolNames: ["bash", "read_file"],
    ...overrides,
  });
}

describe("cache attribution session wire", () => {
  it("state is isolated per host object", () => {
    const a = {};
    const b = {};
    feed(a); // first turn for a only
    const r = feed(b);
    // b's first turn is cold — no leakage from a's history.
    expect(r.miss).toBe(false);
    expect(r.detail).toContain("cold");
  });

  it("compaction note arms exactly one turn then clears", () => {
    const host = {};
    feed(host);
    noteCompactionForCacheAttribution(host);
    const r1 = feed(host, { usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 } });
    expect(r1.cause).toBe("compaction");
    // Flag consumed — the NEXT miss (inside ttl window) must not reuse it.
    const r2 = feed(host, { usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 } });
    expect(r2.cause).not.toBe("compaction");
  });

  it("system prompt text drift is detected through hashing", () => {
    const host = {};
    feed(host);
    const r = feed(host, {
      usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
      systemPromptText: "system v2 — edited",
    });
    expect(r.cause).toBe("system");
  });

  it("tool set drift is detected through name hashing", () => {
    const host = {};
    feed(host);
    const r = feed(host, {
      usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
      toolNames: ["bash", "read_file", "new_plugin_tool"],
    });
    expect(r.cause).toBe("tools");
  });

  it("stable everything with a warm read → no miss surfaces", () => {
    const host = {};
    feed(host);
    const r = feed(host, { usage: { input: 9000, cacheRead: 5500, cacheWrite: 400 } });
    expect(r.miss).toBe(false);
  });
});
