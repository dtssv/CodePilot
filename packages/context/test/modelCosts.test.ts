import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { BUNDLED_MODEL_COSTS, lookupModelCost, resetModelCostCatalogForTests, setModelCostCatalog } from "@codepilot/providers/modelCosts.js";
import { estimateCostUSD } from "../src/tokens.js";

const catalogPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "core", "catalog", "model-costs.json");

describe("model-costs catalog (OpenRouter source)", () => {
  afterEach(() => resetModelCostCatalogForTests());

  it("keeps the bundled seed in sync with catalog/model-costs.json", () => {
    const onDisk = JSON.parse(readFileSync(catalogPath, "utf-8")) as {
      models: unknown;
    };
    expect(onDisk.models).toEqual(BUNDLED_MODEL_COSTS.models);
  });

  it("prices current Claude tiers distinctly (Opus 5.5 vs 5, Fable 5.2)", () => {
    // OpenRouter: Opus 5.5 $4/$20, Opus 5 $5/$25, Fable 5.2 $8/$40.
    expect(lookupModelCost("claude-opus-5.5")).toMatchObject({
      input: 4,
      output: 20,
      cacheRead: 0.2,
      cacheWrite: 5,
    });
    expect(lookupModelCost("claude-opus-5")).toMatchObject({
      input: 5,
      output: 25,
    });
    expect(lookupModelCost("claude-fable-5.2")).toMatchObject({
      input: 8,
      output: 40,
      cacheRead: 0.2,
    });
    expect(lookupModelCost("claude-fable-5.1")).toMatchObject({
      input: 10,
      output: 50,
    });
  });

  it("does not invent prices for models OpenRouter does not list", () => {
    // OpenRouter lists Opus 5 and 5.5, not 5.1; the catalog must not fall back
    // to the Opus 5 price.
    expect(lookupModelCost("claude-opus-5.1")).toBeUndefined();
    expect(lookupModelCost("some-new-model")).toBeUndefined();
    expect(estimateCostUSD("some-new-model", { input: 1_000_000 })).toBeUndefined();
  });

  it("tolerates provider prefixes and both dot/dash version styles", () => {
    expect(lookupModelCost("openrouter/anthropic/claude-opus-5.5")?.output).toBe(20);
    expect(lookupModelCost("claude-opus-5-5")?.output).toBe(20);
    expect(lookupModelCost("us.anthropic.claude-sonnet-4-5")?.output).toBe(15);
  });

  it("maps OpenAI long-context overrides", () => {
    const entry = lookupModelCost("gpt-6.2-astra");
    expect(entry).toMatchObject({
      input: 8,
      output: 40,
      longContextThreshold: 272_000,
      longContext: { input: 16, output: 60, cacheRead: 0.8 },
    });
    // 300K prompt → the whole request is billed at the long-context tier.
    expect(estimateCostUSD("gpt-6.2-astra", { input: 300_000, output: 1_000_000 })).toBeCloseTo(0.3 * 16 + 1 * 60, 6);
  });

  it("uses OpenRouter prices including Gemini 3.8 Flash", () => {
    expect(lookupModelCost("gemini-3.8-flash")).toMatchObject({
      input: 0.825,
      output: 4.125,
      cacheRead: 0.0825,
    });
  });

  it("estimates with cache-read and cache-write prices", () => {
    // Opus 5.5: input 4, output 20, cache read 0.2, cache write 5.
    expect(
      estimateCostUSD("claude-opus-5.5", {
        input: 1_000_000,
        output: 1_000_000,
        cacheRead: 1_000_000,
        cacheWrite: 1_000_000,
      }),
    ).toBeCloseTo(4 + 20 + 0.2 + 5, 6);
  });

  it("accepts a valid replacement catalog and rejects malformed docs", () => {
    expect(
      setModelCostCatalog({
        version: 1,
        models: [{ match: "*x*", input: 1, output: 2 }],
      }),
    ).toBe(true);
    expect(lookupModelCost("x-model")?.output).toBe(2);
    expect(setModelCostCatalog({ models: [] })).toBe(false);
    expect(lookupModelCost("x-model")?.output).toBe(2);
  });
});

describe("setModelCostCatalog validation branches", () => {
  afterEach(() => resetModelCostCatalogForTests());
  const valid = { match: "*x*", input: 1, output: 2 };

  it("rejects non-object docs and docs without a models array", () => {
    expect(setModelCostCatalog(null)).toBe(false);
    expect(setModelCostCatalog("str")).toBe(false);
    expect(setModelCostCatalog({ version: 1 })).toBe(false);
    expect(setModelCostCatalog({ models: "nope" })).toBe(false);
  });

  it("skips malformed rows but accepts the doc when valid rows remain", () => {
    const doc = {
      models: [
        null,
        "garbage",
        { match: "  ", input: 1, output: 2 }, // blank match
        { match: "*a*" }, // missing prices
        { match: "*a*", input: "x", output: 2 }, // non-number input
        { match: "*a*", input: -1, output: 2 }, // negative input
        { match: "*a*", input: Number.NaN, output: 2 }, // NaN input
        { match: "*a*", input: 1, output: 2, cacheRead: -0.5 }, // bad cacheRead
        { match: "*a*", input: 1, output: 2, cacheWrite: "x" }, // bad cacheWrite
        valid,
      ],
    };
    expect(setModelCostCatalog(doc)).toBe(true);
    expect(lookupModelCost("x-model")?.input).toBe(1);
  });

  it("rejects the doc when every row is malformed", () => {
    expect(setModelCostCatalog({ models: [{ match: "*a*" }] })).toBe(false);
    expect(
      setModelCostCatalog({
        models: [null, { match: "", input: 1, output: 2 }],
      }),
    ).toBe(false);
  });

  it("validates longContext shapes and keeps valid overrides", () => {
    const base = { match: "*lc*", input: 1, output: 2 };
    // longContext not an object → row skipped
    expect(setModelCostCatalog({ models: [{ ...base, longContext: 5 }] })).toBe(false);
    // longContext missing prices → row skipped
    expect(setModelCostCatalog({ models: [{ ...base, longContext: { input: 3 } }] })).toBe(false);
    // longContext bad cache prices → row skipped
    expect(
      setModelCostCatalog({
        models: [{ ...base, longContext: { input: 3, output: 4, cacheRead: -1 } }],
      }),
    ).toBe(false);
    expect(
      setModelCostCatalog({
        models: [{ ...base, longContext: { input: 3, output: 4, cacheWrite: "x" } }],
      }),
    ).toBe(false);
    // fully valid longContext survives with its optional cache prices
    expect(
      setModelCostCatalog({
        models: [
          {
            ...base,
            longContext: {
              input: 3,
              output: 4,
              cacheRead: 0.3,
              cacheWrite: 0.5,
            },
          },
        ],
      }),
    ).toBe(true);
    expect(lookupModelCost("lc-model")?.longContext).toEqual({
      input: 3,
      output: 4,
      cacheRead: 0.3,
      cacheWrite: 0.5,
    });
  });

  it("validates longContextThreshold and optional metadata", () => {
    const base = { match: "*t*", input: 1, output: 2 };
    expect(
      setModelCostCatalog({
        models: [{ ...base, longContextThreshold: "big" }],
      }),
    ).toBe(false);
    expect(
      setModelCostCatalog({
        version: 3,
        updatedAt: "2026-12-09",
        models: [
          {
            ...base,
            longContextThreshold: 100000,
            cacheRead: 0.1,
            cacheWrite: 0.2,
          },
        ],
      }),
    ).toBe(true);
    const row = lookupModelCost("t-model");
    expect(row?.longContextThreshold).toBe(100000);
    expect(row?.cacheRead).toBe(0.1);
    expect(row?.cacheWrite).toBe(0.2);
  });

  it("lookupModelCost returns undefined for blank model ids", () => {
    expect(lookupModelCost("")).toBeUndefined();
    expect(lookupModelCost("   ")).toBeUndefined();
  });
});
