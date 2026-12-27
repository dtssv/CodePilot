import { describe, expect, it } from "vitest";
import { buildVolatileSections } from "../src/harness.js";
import type { SystemPromptContext } from "../src/types.js";

function ctx(extra: Partial<SystemPromptContext> = {}): SystemPromptContext {
  return {
    cwd: "/repo",
    memory: {},
    toolNames: [],
    ...extra,
  };
}

describe("relevant memories volatile section", () => {
  it("places the recall block on the parent volatile tail", async () => {
    const sections = await buildVolatileSections(
      ctx({
        relevantMemories: "<relevant_memories>\npnpm test\n</relevant_memories>",
      }),
      { mode: "parent" },
    );
    const recalled = sections.find((s) => s.text.includes("<relevant_memories>"));
    expect(recalled?.text).toContain("pnpm test");
    expect(recalled?.reason).toMatch(/recall/);
  });

  it("omits the section when no notes were recalled", async () => {
    const sections = await buildVolatileSections(ctx(), { mode: "parent" });
    expect(sections.some((s) => s.text.includes("relevant_memories"))).toBe(false);
  });
});
