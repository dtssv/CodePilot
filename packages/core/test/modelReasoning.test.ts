import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUNDLED_MODEL_REASONING,
  getModelReasoningCatalog,
  lookupModelReasoning,
  resetModelReasoningCatalogForTests,
  setModelReasoningCatalog,
  wireForEntry,
  type ModelReasoningDoc,
} from "@codepilot/providers/modelReasoning.js";
import {
  applyEffortWire,
  applyToggleWire,
  budgetForEffort,
  EFFORT_BUDGET,
  headroomFor,
  setPath,
} from "@codepilot/providers/reasoningWire.js";
import { modelGlobMatch } from "@codepilot/providers/modelGlob.js";

beforeEach(() => resetModelReasoningCatalogForTests());
afterEach(() => resetModelReasoningCatalogForTests());

const catalogPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "catalog",
  "model-reasoning.json",
);

describe("model-reasoning catalog seed", () => {
  it("keeps the bundled seed in sync with catalog/model-reasoning.json", () => {
    // The JSON is what ships to GitHub; the TS constant is the offline seed.
    // A drift here means an offline user silently gets different tiers.
    const onDisk = JSON.parse(readFileSync(catalogPath, "utf-8")) as ModelReasoningDoc;
    expect(onDisk.models).toEqual(BUNDLED_MODEL_REASONING.models);
    expect(onDisk.wires).toEqual(BUNDLED_MODEL_REASONING.wires);
  });

  it("resolves the first matching row (specific globs before generic)", () => {
    expect(lookupModelReasoning("gpt-5-pro")?.match).toBe("gpt-5*pro*");
    expect(lookupModelReasoning("gpt-5-mini")?.match).toBe("gpt-5*mini");
    expect(lookupModelReasoning("gpt-5")?.match).toBe("gpt-5*");
    expect(lookupModelReasoning("gpt-5-chat-latest")?.levels).toEqual([]);
  });

  it("tolerates gateway prefixes", () => {
    expect(lookupModelReasoning("nvfree/z-ai/glm-5.3-flash")?.match).toBe("glm-5*");
    expect(lookupModelReasoning("radfree/MiMo-V2.6-Flash")).toBeUndefined();
  });
});

describe("setModelReasoningCatalog", () => {
  it("replaces the active document", () => {
    const doc: ModelReasoningDoc = {
      version: 2,
      wires: { "custom-effort": { kind: "effort", field: "verbosity" } },
      models: [{ match: "acme-*", wire: "custom-effort", levels: ["low", "max"] }],
    };
    expect(setModelReasoningCatalog(doc)).toBe(true);
    expect(getModelReasoningCatalog().version).toBe(2);
    expect(lookupModelReasoning("acme-1")?.levels).toEqual(["low", "max"]);
    expect(wireForEntry(lookupModelReasoning("acme-1"))).toEqual({
      kind: "effort",
      field: "verbosity",
    });
  });

  it("rejects malformed documents and keeps the previous tiers", () => {
    // A bad upstream push must never blank the picker.
    expect(setModelReasoningCatalog({ wires: {}, models: [] })).toBe(false);
    expect(setModelReasoningCatalog("nope")).toBe(false);
    // Row referencing an unknown wire is dropped; with no valid rows left the
    // document is rejected.
    expect(
      setModelReasoningCatalog({
        wires: {},
        models: [{ match: "x*", wire: "missing", levels: ["low"] }],
      }),
    ).toBe(false);
    expect(getModelReasoningCatalog()).toBe(BUNDLED_MODEL_REASONING);
  });

  it("drops unknown levels but keeps the row", () => {
    expect(
      setModelReasoningCatalog({
        wires: { w: { kind: "effort", field: "reasoning_effort" } },
        models: [{ match: "y*", wire: "w", levels: ["low", "ultra"], default: "low" }],
      }),
    ).toBe(true);
    expect(lookupModelReasoning("y-1")?.levels).toEqual(["low"]);
  });

  it("ignores a default that is not among the levels", () => {
    expect(
      setModelReasoningCatalog({
        wires: { w: { kind: "effort", field: "reasoning_effort" } },
        models: [{ match: "z*", wire: "w", levels: ["low", "high"], default: "max" }],
      }),
    ).toBe(true);
    // Falls back to the last level rather than inventing a default.
    expect(lookupModelReasoning("z-1")?.default).toBe("high");
  });
});

describe("modelGlobMatch", () => {
  it("supports `*`, `?` and character classes", () => {
    expect(modelGlobMatch("gpt-5*", "gpt-5-mini")).toBe(true);
    expect(modelGlobMatch("grok-[3-9]*", "grok-4")).toBe(true);
    expect(modelGlobMatch("grok-[3-9]*", "grok-2")).toBe(false);
    expect(modelGlobMatch("o?", "o3")).toBe(true);
    expect(modelGlobMatch("o?", "o33")).toBe(false);
  });

  it("is anchored and case-insensitive", () => {
    expect(modelGlobMatch("GLM-5*", "glm-5.3")).toBe(true);
    expect(modelGlobMatch("glm-5*", "x-glm-5.3")).toBe(false);
  });

  it("falls back to the basename after the last slash", () => {
    expect(modelGlobMatch("glm-5*", "nvfree/z-ai/glm-5.3-flash")).toBe(true);
  });

  it("treats an unterminated bracket as a literal", () => {
    expect(modelGlobMatch("a[b", "a[b")).toBe(true);
  });
});

describe("reasoning wires", () => {
  const effortWire = { kind: "effort", field: "reasoning.effort", summary: "auto" } as const;

  it("sets a dotted effort path plus its summary sibling", () => {
    const body: Record<string, unknown> = {};
    expect(applyEffortWire(body, effortWire, "xhigh")).toBe(true);
    expect(body).toEqual({ reasoning: { effort: "xhigh", summary: "auto" } });
  });

  it("ignores a non-effort wire so the caller keeps its default field", () => {
    const body: Record<string, unknown> = {};
    expect(applyEffortWire(body, { kind: "budget", field: "thinking.budget_tokens" }, "low")).toBe(
      false,
    );
    expect(body).toEqual({});
  });

  it("collapses a toggle wire to an enabled/disabled object", () => {
    const body: Record<string, unknown> = {};
    expect(applyToggleWire(body, { kind: "toggle", field: "thinking" }, true)).toBe(true);
    expect(body).toEqual({ thinking: { type: "enabled" } });
    expect(applyToggleWire(body, { kind: "toggle", field: "thinking" }, false)).toBe(true);
    expect(body).toEqual({ thinking: { type: "disabled" } });
  });

  it("maps every level to a budget, honouring the catalog minimum", () => {
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      expect(budgetForEffort(level, undefined)).toBe(EFFORT_BUDGET[level]);
    }
    expect(
      budgetForEffort("minimal", { kind: "budget", field: "x", min: 2048 }),
    ).toBe(2048);
  });

  it("prefers catalog headroom over the adapter default", () => {
    expect(headroomFor({ kind: "budget", field: "x", answerHeadroom: 8192 }, 4096)).toBe(8192);
    expect(headroomFor({ kind: "budget", field: "x" }, 4096)).toBe(4096);
    expect(headroomFor(undefined, 4096)).toBe(4096);
  });

  it("setPath creates intermediate objects and overwrites scalars", () => {
    const body: Record<string, unknown> = { reasoning: "scalar" };
    setPath(body, "reasoning.effort", "high");
    expect(body).toEqual({ reasoning: { effort: "high" } });
    setPath(body, "single", 1);
    expect(body.single).toBe(1);
  });
});
