// staticPrefixBudget acceptance (review prescription): the budget scales with
// the model window — min(3500, window*0.15) — so a small-context model is not
// held to a large-context prefix allowance, and evals can assert the surface.

import { describe, expect, it, vi } from "vitest";
import {
  STATIC_PREFIX_TARGET_TOKENS,
  staticPrefixBudget,
  warnStaticPrefixBudget,
  assertStaticPrefixBudget,
} from "@codepilot/system-prompt/build.js";

describe("staticPrefixBudget window scaling", () => {
  it("falls back to the global constant when the window is unknown", () => {
    expect(staticPrefixBudget(undefined)).toBe(STATIC_PREFIX_TARGET_TOKENS);
    expect(staticPrefixBudget(0)).toBe(STATIC_PREFIX_TARGET_TOKENS);
    expect(staticPrefixBudget(Number.NaN)).toBe(STATIC_PREFIX_TARGET_TOKENS);
  });

  it("large windows keep the 3500 cap — the constant is a ceiling, not a floor", () => {
    expect(staticPrefixBudget(200_000)).toBe(3500);
    expect(staticPrefixBudget(1_000_000)).toBe(3500);
  });

  it("small windows scale down to 15% — a 4k model cannot afford a 3.5k prefix", () => {
    expect(staticPrefixBudget(4_096)).toBe(614);
    expect(staticPrefixBudget(16_000)).toBe(2_400);
  });
});

describe("warnStaticPrefixBudget scaling", () => {
  it("warns below the global constant when the window is small", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      // 700 tokens: fine for a 200k model, over budget for a 4k one.
      warnStaticPrefixBudget([{ name: "a", text: "", tokens: 700 }], 700, 4_096);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("target 614"));
      warn.mockClear();
      warnStaticPrefixBudget([{ name: "a", text: "", tokens: 700 }], 700, 200_000);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("assertStaticPrefixBudget scaling", () => {
  it("the throw threshold follows the window-scaled budget", () => {
    expect(() => assertStaticPrefixBudget(700, 4_096)).toThrow(/over budget/);
    expect(() => assertStaticPrefixBudget(700, 200_000)).not.toThrow();
  });
});
