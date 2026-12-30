import { describe, expect, it } from "vitest";
import { compactionGeometry } from "../src/geometry.js";
import { capabilitiesForModel } from "../src/tokens.js";

describe("compactionGeometry per-model trigger scope", () => {
  it("an absolute triggerTokens declaration replaces the fraction-derived trigger", () => {
    // Window 100k, default fraction 0.92 → fraction trigger 92k. A model
    // declaring 50k compacts earlier.
    const geometry = compactionGeometry({
      window: 100_000,
      triggerTokens: 50_000,
    });
    expect(geometry.hardTrigger).toBe(50_000);
  });

  it("triggerTokens is clamped to the usable window so a declaration can never push compaction past what fits", () => {
    // Window 100k, maxOutputTokens default 8192 reserve → hardUsable 91_808.
    // A 200k declaration must clamp down, never up.
    const geometry = compactionGeometry({
      window: 100_000,
      triggerTokens: 200_000,
    });
    expect(geometry.hardTrigger).toBeLessThanOrEqual(geometry.hardUsable);
    expect(geometry.hardTrigger).toBe(geometry.hardUsable);
  });

  it("the soft trigger still derives from the resolved hard trigger", () => {
    const geometry = compactionGeometry({
      window: 100_000,
      triggerTokens: 50_000,
    });
    expect(geometry.softTrigger).toBeLessThanOrEqual(geometry.hardTrigger);
    expect(geometry.softTrigger).toBeGreaterThan(0);
  });

  it("honours a configured background threshold fraction and clamps it below the hard trigger", () => {
    const geometry = compactionGeometry({
      window: 200_000,
      backgroundThresholdFraction: 0.7,
    });
    expect(geometry.softTrigger).toBe(140_000);
    expect(geometry.softTrigger).toBeLessThan(geometry.hardTrigger);

    const clampedHigh = compactionGeometry({
      window: 100_000,
      thresholdFraction: 0.8,
      backgroundThresholdFraction: 0.95,
    });
    expect(clampedHigh.softTrigger).toBe(clampedHigh.hardTrigger - 1);

    const clampedLow = compactionGeometry({
      window: 100_000,
      backgroundThresholdFraction: 0.01,
    });
    expect(clampedLow.softTrigger).toBe(Math.floor(clampedLow.hardTrigger / 2));
  });

  it("absent triggerTokens keeps the fraction-derived trigger unchanged", () => {
    const geometry = compactionGeometry({ window: 100_000 });
    // floor(100000 * 0.88) = 88000 sits below hardUsable (91808).
    expect(geometry.hardTrigger).toBe(88_000);
  });
});

describe("capabilitiesForModel autoCompactScope pass-through", () => {
  it("resolves a configured autoCompactScope for the active provider's model", () => {
    const caps = capabilitiesForModel(
      {
        provider: "stub",
        providers: {
          stub: {
            modelCapabilities: {
              "model-x": {
                contextWindow: 100_000,
                autoCompactScope: { triggerTokens: 50_000 },
              },
            },
          },
        },
      },
      "model-x",
    );
    expect(caps?.autoCompactScope).toEqual({ triggerTokens: 50_000 });
  });
});
