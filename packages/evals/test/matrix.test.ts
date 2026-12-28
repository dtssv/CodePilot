import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Event } from "@codepilot/core";
import { EVAL_TASKS } from "../src/plan.js";
import { formatMatrixReport, passAtK, perModel, planMatrix, runMatrix, spreadOf, type EvalVariant } from "../src/matrix.js";
import { createReferenceRunner } from "../src/runners/reference.js";
import { usageFromEvents } from "../src/runners/sessionHost.js";
import type { HostRunner } from "../src/runners/types.js";
import { estimateCostUsd } from "../src/types.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "codepilot-matrix-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("passAtK (unbiased estimator)", () => {
  it("matches 1 - C(n-c,k)/C(n,k)", () => {
    expect(passAtK(5, 0, 1)).toBe(0);
    expect(passAtK(5, 5, 1)).toBe(1);
    expect(passAtK(5, 1, 1)).toBeCloseTo(0.2, 10);
    expect(passAtK(5, 2, 2)).toBeCloseTo(0.7, 10);
    expect(passAtK(5, 1, 5)).toBe(1);
    expect(passAtK(10, 3, 3)).toBeCloseTo(1 - 35 / 120, 10);
  });

  it("returns null with fewer runs than k and rejects impossible counts", () => {
    expect(passAtK(3, 1, 5)).toBeNull();
    expect(() => passAtK(3, 4, 1)).toThrow(RangeError);
    expect(() => passAtK(3, 1, 0)).toThrow(RangeError);
  });
});

describe("planMatrix", () => {
  it("expands task x variant x repetition and alternates variant order per repetition", () => {
    const v = (id: string): EvalVariant => ({
      id,
      createRunner: () => createReferenceRunner(),
    });
    const arms = planMatrix(EVAL_TASKS.slice(0, 2), [v("a"), v("b")], 2);
    expect(arms).toHaveLength(8);
    expect(arms.slice(0, 2).map((a) => `${a.variantId}@${a.repetition}`)).toEqual(["a@1", "b@1"]);
    expect(arms.slice(4, 6).map((a) => `${a.variantId}@${a.repetition}`)).toEqual(["b@2", "a@2"]);
  });
});

describe("runMatrix", () => {
  it("scores pass@k, flags flaky and blocked cells, keeps cost unavailable when unknown", async () => {
    const task = EVAL_TASKS.find((t) => t.id === "edit-fix-typo")!;
    const solve = createReferenceRunner();
    const idle = createReferenceRunner(() => [{ text: "Done." }]);
    let calls = 0;
    // Solves the task on odd calls only: 3 of 5 runs.
    const flakyRunner: HostRunner = {
      kind: "flaky",
      async run(t, dir) {
        calls += 1;
        const { transcript } = await (calls % 2 === 0 ? idle : solve).run(t, dir);
        const usage = {
          inputTokens: 1000,
          outputTokens: 100,
          cacheReadTokens: 3000,
          requests: calls,
          costUsd: 0.01,
        };
        return { transcript, usage };
      },
    };
    const variants: EvalVariant[] = [
      { id: "steady", createRunner: () => createReferenceRunner() },
      { id: "flaky", createRunner: () => flakyRunner },
      {
        id: "broken",
        createRunner: () => ({
          kind: "broken",
          run: async () => {
            throw new Error("gateway unreachable");
          },
        }),
      },
    ];
    const seen: string[] = [];
    const report = await runMatrix({
      tasks: [task],
      variants,
      repetitions: 5,
      workspaceParent: tmp,
      keepTranscripts: false,
      onArm: (r) => seen.push(`${r.variantId}:${r.outcome}`),
    });
    expect(report.ks).toEqual([1, 5]);
    expect(report.records).toHaveLength(15);
    expect(seen).toHaveLength(15);

    const cell = (id: string) => report.cells.find((c) => c.variantId === id)!;
    expect(cell("steady")).toMatchObject({
      runs: 5,
      passes: 5,
      flaky: false,
      blocked: false,
    });
    expect(cell("steady").passAtK).toEqual({ "1": 1, "5": 1 });
    expect(cell("steady").costUsd).toBeNull(); // scripted usage has no price

    expect(cell("flaky")).toMatchObject({
      runs: 5,
      passes: 3,
      flaky: true,
      blocked: false,
    });
    expect(cell("flaky").passAtK["1"]).toBeCloseTo(0.6, 10);
    expect(cell("flaky").passAtK["5"]).toBe(1);
    expect(cell("flaky").costUsd).toBeCloseTo(0.05, 10);
    expect(cell("flaky").tokens.input).toBe(5000);
    expect(cell("flaky").cacheHitRate).toBeCloseTo(0.75, 10);
    expect(cell("flaky").steps).toEqual({
      mean: 3,
      min: 1,
      max: 5,
      stdev: Math.sqrt(2.5),
    });
    expect(cell("flaky").promptTokens).toEqual({
      mean: 4000,
      min: 4000,
      max: 4000,
      stdev: 0,
    });

    // Errored arms are not failures: no score, and the cell is blocked.
    expect(cell("broken")).toMatchObject({
      runs: 0,
      passes: 0,
      errored: 5,
      blocked: true,
    });
    expect(cell("broken").passAtK).toEqual({ "1": null, "5": null });
    expect(cell("broken")).toMatchObject({
      steps: null,
      promptTokens: null,
      cacheHitRate: null,
      costUsd: null,
    });
    const broken = report.variants.find((v) => v.variantId === "broken")!;
    expect(broken.passRate).toBeNull();
    expect(broken.blockedTasks).toEqual(["edit-fix-typo"]);
    expect(report.records.find((r) => r.variantId === "broken")?.error).toMatch(/gateway unreachable/);

    const md = formatMatrixReport(report);
    expect(md).toContain("| flaky | 5 | 0 | 60.0% | 60.0% | 100.0% | 3 | 20000/500 | 75.0% | $0.0500 | edit-fix-typo | - |");
    expect(md).toContain("| edit-fix-typo | flaky | 3/5 | 3 ± 1.6 (1–5) |");
    expect(md).toContain("unavailable");
  }, 180_000);

  it("rejects a non-positive repetition count", async () => {
    await expect(runMatrix({ tasks: [], variants: [], repetitions: 0 })).rejects.toThrow(RangeError);
  });
});

describe("spreadOf", () => {
  it("has no deviation for one run and nothing for none", () => {
    expect(spreadOf([])).toBeNull();
    expect(spreadOf([4])).toEqual({ mean: 4, min: 4, max: 4, stdev: null });
  });
});

describe("perModel", () => {
  it("repeats the variants for every model under distinct ids", () => {
    const seen: string[] = [];
    const variants = perModel(["m1", "m2"], (model) => {
      seen.push(model);
      return [{ id: "baseline", createRunner: () => createReferenceRunner() }];
    });
    expect(seen).toEqual(["m1", "m2"]);
    expect(variants.map((v) => v.id)).toEqual(["m1/baseline", "m2/baseline"]);
  });
});

describe("usageFromEvents", () => {
  it("takes the last usage snapshot per request, adds rollups, and prices the run", () => {
    const req = { type: "request", startedAt: 0, finishedAt: 1, durationMs: 1 };
    const events = [
      { type: "usage", usage: { input: 100, output: 0 } },
      { type: "usage", usage: { input: 100, output: 50 } },
      req,
      { type: "usage", usage: { input: 300, output: 20, cacheRead: 200 } },
      req,
      { type: "usage", usage: { input: 10, output: 5 }, rollup: true },
    ] as unknown as Event[];
    const pricing = {
      inputPerMTok: 1,
      outputPerMTok: 2,
      cacheReadPerMTok: 0.1,
      inputIncludesCacheRead: true,
    };
    const u = usageFromEvents(events, pricing);
    expect(u).toMatchObject({
      inputTokens: 410,
      outputTokens: 75,
      cacheReadTokens: 200,
      requests: 2,
    });
    expect(u.costUsd).toBeCloseTo((210 * 1 + 75 * 2 + 200 * 0.1) / 1e6, 12);
    expect(estimateCostUsd(u, pricing)).toBeCloseTo(u.costUsd!, 12);
    // No price and nothing reported: cost stays absent (not 0).
    expect(usageFromEvents(events).costUsd).toBeUndefined();
  });

  it("prefers a provider-reported costUSD over the price table", () => {
    const events = [
      { type: "usage", usage: { input: 100, output: 10, costUSD: 0.5 } },
      { type: "request", startedAt: 0, finishedAt: 1, durationMs: 1 },
    ] as unknown as Event[];
    expect(usageFromEvents(events, { inputPerMTok: 1, outputPerMTok: 1 }).costUsd).toBe(0.5);
  });
});
