// Model-declared instructions: a capability-referenced template lands in the
// static prefix as a model-sourced section, positioned after the core policy
// blocks so it reads as the final refinement layer of the cached tier.

import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "@codepilot/system-prompt/build.js";

function minimalCtx(extra: Record<string, unknown> = {}) {
  return {
    cwd: "/tmp",
    memory: {},
    toolNames: [],
    ...extra,
  } as never;
}

describe("model instructions section", () => {
  it("modelInstructions text lands in the static prefix", async () => {
    const result = await buildSystemPrompt(
      minimalCtx({ modelInstructions: "Always answer in terse bullet points." }),
    );
    expect(result.staticPrefix).toContain("Always answer in terse bullet points.");
  });

  it("the section is attributed as model-sourced in the composition", async () => {
    const result = await buildSystemPrompt(
      minimalCtx({ modelInstructions: "Prefer tables for comparisons." }),
    );
    const section = result.composition?.static.find((s) => s.name === "model-instructions");
    expect(section).toBeDefined();
    expect(section?.text).toContain("Prefer tables for comparisons.");
  });

  it("absent modelInstructions produce no model-instructions section", async () => {
    const result = await buildSystemPrompt(minimalCtx());
    expect(result.composition?.static.find((s) => s.name === "model-instructions")).toBeUndefined();
    expect(result.staticPrefix).not.toContain("model-instructions");
  });

  it("model instructions sort after the core identity block", async () => {
    const result = await buildSystemPrompt(
      minimalCtx({ modelInstructions: "Never use passive voice." }),
    );
    const idx = result.staticPrefix.indexOf("Never use passive voice.");
    const identityIdx = result.staticPrefix.search(/you are/i);
    expect(idx).toBeGreaterThan(-1);
    expect(identityIdx).toBeGreaterThan(-1);
    expect(idx).toBeGreaterThan(identityIdx);
  });
});
