// Assembly-time section surfaces: plugin-contributed sections merge into the
// static tier, and the adjudication seam rewrites or deletes materialized
// sections before they join. Both surfaces run before the requires-filtered
// join so the model reads exactly what survives them.

import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "@codepilot/system-prompt";

function ctx(overrides: Record<string, unknown> = {}) {
  return {
    cwd: "/tmp",
    memory: {},
    toolNames: ["read_file", "grep", "bash"],
    model: "m",
    provider: "anthropic",
    mode: "agent" as const,
    ...overrides,
  } as Parameters<typeof buildSystemPrompt>[0];
}

describe("additionalSections — contributed sections in the static tier", () => {
  it("a contributed section appears in the static prefix", async () => {
    const r = await buildSystemPrompt(
      ctx({
        additionalSections: [
          {
            name: "compliance",
            order: 1500,
            source: "plugin",
            text: "COMPLIANCE-MARKER-777",
          },
        ],
      }),
    );
    expect(r.staticPrefix).toContain("COMPLIANCE-MARKER-777");
  });

  it("contributed sections sort after core sections by their user-zone order", async () => {
    const r = await buildSystemPrompt(
      ctx({
        additionalSections: [
          {
            name: "compliance",
            order: 1500,
            source: "plugin",
            text: "COMPLIANCE-MARKER-777",
          },
        ],
      }),
    );
    const sections = r.sections ?? [];
    const compIdx = sections.findIndex((s) => s.name === "compliance");
    expect(compIdx).toBeGreaterThan(-1);
    // Core sections all carry orders below 1000; the contributed one must
    // not precede any of them.
    const coreNames = sections.filter((s) => s.name !== "compliance" && s.name !== "model-instructions").map((s) => s.name);
    for (const core of coreNames) {
      expect(sections.findIndex((s) => s.name === core)).toBeLessThan(compIdx);
    }
  });

  it("a requires-filtered contributed section drops when its tool is absent", async () => {
    const r = await buildSystemPrompt(
      ctx({
        additionalSections: [
          {
            name: "needs-mcp",
            order: 1500,
            source: "plugin",
            requires: ["nonexistent_tool_xyz"],
            text: "SHOULD-NOT-RENDER",
          },
        ],
      }),
    );
    expect(r.staticPrefix).not.toContain("SHOULD-NOT-RENDER");
  });
});

describe("sectionAdjudicator — rewrite surface", () => {
  it("the adjudicator sees materialized sections and rewrites reach the model", async () => {
    const seen: string[] = [];
    const r = await buildSystemPrompt(
      ctx({
        sectionAdjudicator: (input: { section: string; text: string }) => {
          seen.push(input.section);
          if (input.section === "safety") return Promise.resolve({ text: "ADJUDICATED-SAFETY" });
          return Promise.resolve(undefined);
        },
      }),
    );
    // Every materialized core section passed through the seam; the safety
    // block renders for the default agent profile, so its rewrite must too.
    expect(seen.length).toBeGreaterThan(3);
    expect(seen).toContain("safety");
    expect(r.staticPrefix).toContain("ADJUDICATED-SAFETY");
  });

  it("a null adjudication result deletes the section", async () => {
    const probe = await buildSystemPrompt(ctx());
    const victim = (probe.sections ?? []).find((s) => s.name !== "model-instructions")?.name;
    expect(victim).toBeDefined();
    const original = (probe.sections ?? []).find((s) => s.name === victim)?.text;
    expect(original).toBeTruthy();
    const r = await buildSystemPrompt(
      ctx({
        sectionAdjudicator: (input: { section: string }) => (input.section === victim ? Promise.resolve({ text: null }) : Promise.resolve(undefined)),
      }),
    );
    expect(r.staticPrefix).not.toContain(original as string);
    expect((r.sections ?? []).some((s) => s.name === victim)).toBe(false);
  });

  it("adjudication reaches contributed sections exactly like core ones", async () => {
    const r = await buildSystemPrompt(
      ctx({
        additionalSections: [
          {
            name: "compliance",
            order: 1500,
            source: "plugin",
            text: "original plugin text",
          },
        ],
        sectionAdjudicator: (input: { section: string }) =>
          input.section === "compliance" ? Promise.resolve({ text: "hook-rewritten plugin text" }) : Promise.resolve(undefined),
      }),
    );
    expect(r.staticPrefix).toContain("hook-rewritten plugin text");
    expect(r.staticPrefix).not.toContain("original plugin text");
  });

  it("requires-filtered-out sections are never adjudicated — no wasted spawns", async () => {
    const seen: string[] = [];
    await buildSystemPrompt(
      ctx({
        additionalSections: [
          {
            name: "ghost",
            order: 1500,
            source: "plugin",
            requires: ["nonexistent_tool_xyz"],
            text: "x",
          },
        ],
        sectionAdjudicator: (input: { section: string }) => {
          seen.push(input.section);
          return Promise.resolve(undefined);
        },
      }),
    );
    expect(seen).not.toContain("ghost");
  });

  it("without an adjudicator the assembly is byte-identical to before", async () => {
    const a = await buildSystemPrompt(ctx());
    const b = await buildSystemPrompt(ctx({ sectionAdjudicator: undefined }));
    expect(a.staticPrefix).toBe(b.staticPrefix);
  });
});
