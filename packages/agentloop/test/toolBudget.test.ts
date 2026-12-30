import { describe, expect, it } from "vitest";
import {
  DEFAULT_TOOL_RESULT_TOKEN_BUDGET_PER_MESSAGE,
  enforceToolResultBudget,
  MAX_TOOL_RESULT_CHARS_PER_MESSAGE,
  resolveToolResultBudgetPolicy,
} from "../src/agentToolBudget.js";

describe("enforceToolResultBudget", () => {
  it("leaves small results alone", async () => {
    const arts = new Map<string, string>();
    const out = await enforceToolResultBudget(
      [
        { content: "a".repeat(100), name: "read_file" },
        { content: "b".repeat(200), name: "grep" },
      ],
      async (text) => {
        const ref = `art_${arts.size}`;
        arts.set(ref, text);
        return ref;
      },
      50_000,
    );
    expect(out[0]!.content.length).toBe(100);
    expect(out[1]!.content.length).toBe(200);
    expect(arts.size).toBe(0);
  });

  it("shrinks the largest results until under budget", async () => {
    const arts = new Map<string, string>();
    const big = "x".repeat(120_000);
    const mid = "y".repeat(90_000);
    const out = await enforceToolResultBudget(
      [
        { content: big, name: "grep" },
        { content: mid, name: "bash" },
        { content: "ok", name: "ls" },
      ],
      async (text, hint) => {
        const ref = `art_${arts.size}_${hint}`;
        arts.set(ref, text);
        return ref;
      },
      100_000,
    );
    const total = out.reduce((s, i) => s + i.content.length, 0);
    expect(total).toBeLessThanOrEqual(100_000);
    expect(out[2]!.content).toBe("ok");
    expect(out.some((i) => i.artifactRef)).toBe(true);
    expect(out.some((i) => i.content.includes("omitted"))).toBe(true);
  });

  it("uses token units and preserves the retrieval path while enforcing the aggregate budget", async () => {
    const arts = new Map<string, string>();
    const estimate = (text: string) => Math.ceil(text.length / 10);
    const out = await enforceToolResultBudget(
      [
        { content: "a".repeat(900), name: "read_file" },
        { content: "b".repeat(900), name: "grep" },
      ],
      async (text, hint) => {
        const ref = `art_${arts.size}_${hint}`;
        arts.set(ref, text);
        return ref;
      },
      { unit: "tokens", budget: 100, omission: "middle", estimate },
    );
    const total = out.reduce((sum, item) => sum + estimate(item.content), 0);
    expect(total).toBeLessThanOrEqual(100);
    expect(out.every((item) => item.artifactRef)).toBe(true);
    expect(out.some((item) => item.content.includes("100 tokens"))).toBe(true);
    expect(out.some((item) => item.content.includes("read_artifact"))).toBe(true);
  });

  it("tail omission keeps the head only when the model policy selects it", async () => {
    const body = `${"head\n".repeat(200)}MIDDLE-${"x".repeat(2_000)}${"tail\n".repeat(200)}`;
    const out = await enforceToolResultBudget([{ content: body, name: "bash" }], async () => "artifact1", {
      unit: "chars",
      budget: 1_000,
      omission: "tail",
      estimate: (text) => text.length,
    });
    expect(out[0]!.content).toContain("head");
    expect(out[0]!.content).not.toContain("tail");
    expect(out[0]!.content).toContain("full output in artifact artifact1");
  });

  it("resolves model-capability policy and falls back to a conservative token default", () => {
    expect(
      resolveToolResultBudgetPolicy({
        contextWindow: 100_000,
        modalities: ["text"],
        truncationPolicy: {
          toolResults: { unit: "chars", budget: 1234, omission: "tail" },
        },
      }),
    ).toMatchObject({
      unit: "chars",
      budget: 1234,
      omission: "tail",
      source: "model-capability",
    });
    expect(resolveToolResultBudgetPolicy(undefined)).toMatchObject({
      unit: "tokens",
      source: "default",
    });
  });

  it("caps a single oversized result by maxResult before the aggregate budget", async () => {
    const arts = new Map<string, string>();
    const estimate = (text: string) => Math.ceil(text.length / 10);
    const out = await enforceToolResultBudget(
      [{ content: "x".repeat(20_000), name: "read_file" }],
      async (text, hint) => {
        const ref = `art_${arts.size}_${hint}`;
        arts.set(ref, text);
        return ref;
      },
      { unit: "tokens", budget: 10_000, maxResult: 1_000, omission: "middle", estimate },
    );
    expect(estimate(out[0]!.content)).toBeLessThanOrEqual(1_000);
    expect(out[0]!.artifactRef).toBeTruthy();
    expect(out[0]!.content).toContain("single tool-result limit");
    expect(out[0]!.content).toContain("read_artifact");
  });

  it("resolves model maxResult with a conservative default", () => {
    expect(
      resolveToolResultBudgetPolicy({
        contextWindow: 100_000,
        modalities: ["text"],
        truncationPolicy: { toolResults: { unit: "tokens", budget: 24_000, maxResult: 4_000 } },
      }).maxResult,
    ).toBe(4_000);
    expect(resolveToolResultBudgetPolicy(undefined).maxResult).toBe(10_000);
  });

  it("default budget matches the exported constant", () => {
    expect(MAX_TOOL_RESULT_CHARS_PER_MESSAGE).toBe(200_000);
    expect(DEFAULT_TOOL_RESULT_TOKEN_BUDGET_PER_MESSAGE).toBe(24_000);
  });
});
