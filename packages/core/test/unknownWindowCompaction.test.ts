// Unknown-window policy: when neither config nor the provider preset states a
// context window, proactive compaction must never fire — the generic fallback
// exists for output sizing, not for destroying large-window cache economics.

import { describe, expect, it } from "vitest";
import { contextWindowKnown } from "../src/session/compactionBind.js";

describe("contextWindowKnown", () => {
  it("config contextWindow is authoritative", () => {
    expect(contextWindowKnown({ contextWindow: 128_000 }, "m")).toBe(true);
  });

  it("provider preset capabilities count as known", () => {
    const config = {
      provider: "p",
      providers: { p: { modelCapabilities: { m: { contextWindow: 1_000_000 } } } },
    };
    expect(contextWindowKnown(config, "m")).toBe(true);
  });

  it("nothing stated means unknown — no proactive compaction", () => {
    expect(contextWindowKnown({}, "m")).toBe(false);
    expect(contextWindowKnown({ provider: "p", providers: {} }, "m")).toBe(false);
    expect(
      contextWindowKnown(
        { provider: "p", providers: { p: { modelCapabilities: {} } } },
        "m",
      ),
    ).toBe(false);
  });

  it("zero/negative config windows do not count", () => {
    expect(contextWindowKnown({ contextWindow: 0 }, "m")).toBe(false);
  });
});
