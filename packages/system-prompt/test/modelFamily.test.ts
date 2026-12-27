import { describe, expect, it } from "vitest";
import { buildSystemPrompt, staticPrefixBudget } from "../src/build.js";
import { builtinFamilyInstructions, detectModelFamily, resolveModelInstructions } from "../src/modelFamily.js";

describe("model family prompt selection", () => {
  it("maps ids onto one family each", () => {
    expect(detectModelFamily("claude-sonnet-4")).toBe("anthropic");
    expect(detectModelFamily("gpt-5.4")).toBe("gpt");
    expect(detectModelFamily("o3-mini")).toBe("gpt");
    expect(detectModelFamily("kimi-k2")).toBe("kimi");
    expect(detectModelFamily("gemini-2.5-pro")).toBe("gemini");
    expect(detectModelFamily("mock-model")).toBe("generic");
  });

  it("lets a resolved user template replace the builtin family delta", () => {
    const builtin = builtinFamilyInstructions("claude-sonnet-4");
    expect(builtin).toBeTruthy();
    expect(
      resolveModelInstructions({
        model: "claude-sonnet-4",
        instructionsRef: "terse",
        templates: { terse: "Answer in terse single sentences." },
      }),
    ).toBe("Answer in terse single sentences.");
    expect(
      resolveModelInstructions({
        model: "claude-sonnet-4",
        instructionsRef: "missing",
        templates: { terse: "unused" },
      }),
    ).toBe(builtin);
  });

  it("keeps every family prefix inside the static budget", async () => {
    for (const model of ["claude-sonnet-4", "gpt-5.4", "kimi-k2", "gemini-2.5-pro", "mock-model"]) {
      const result = await buildSystemPrompt({
        cwd: "/tmp",
        memory: {},
        toolNames: ["read_file", "bash"],
        model,
        modelInstructions: resolveModelInstructions({ model }),
      });
      const tokens = result.sections?.reduce((n, s) => n + s.tokens, 0) ?? 0;
      expect(tokens).toBeLessThanOrEqual(staticPrefixBudget(200_000));
    }
  });
});
