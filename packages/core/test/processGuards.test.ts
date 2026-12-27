// processGuards pure logic: rejection formatting must survive hostile objects
// (a throwing toString must not crash the guard itself), and plugin attribution
// decides the log classification operators filter on.

import { describe, expect, it } from "vitest";

import { formatReason, pluginAttributed } from "../src/processGuards.js";

describe("formatReason", () => {
  it("errors render their stack when present", () => {
    const err = new Error("boom");
    expect(formatReason(err)).toBe(err.stack);
  });

  it("plain values stringify", () => {
    expect(formatReason("plain string")).toBe("plain string");
    expect(formatReason(42)).toBe("42");
  });

  it("a throwing toString cannot crash the guard", () => {
    const hostile = {
      toString() {
        throw new Error("hostile");
      },
    };
    expect(formatReason(hostile)).toBe("[unprintable rejection]");
  });
});

describe("pluginAttributed", () => {
  it("plugin paths attribute correctly", () => {
    expect(pluginAttributed("at x (/home/u/.codepilot/plugins/weather/index.js:1)")).toBe(true);
    expect(pluginAttributed("codepilot-plugin-runtime failed")).toBe(true);
  });

  it("core frames do not attribute to plugins", () => {
    expect(pluginAttributed("at x (/repo/packages/core/src/agent.ts:1)")).toBe(false);
  });
});
