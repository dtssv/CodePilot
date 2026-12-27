import { beforeAll, describe, expect, it } from "vitest";
import { formatOfflineReportMarkdown, type OfflineEvalReport, runOfflineEvaluations } from "../src/offline/report.js";

let report: OfflineEvalReport;

beforeAll(async () => {
  report = await runOfflineEvaluations();
}, 240_000);

describe("offline deterministic evaluation report", () => {
  it("skill/path-trigger corpus reaches full precision/recall through real Session file operations", () => {
    const skill = report.results.skillPathTrigger;
    expect(skill.corpusSize).toBe(20);
    expect(skill.pairMetrics.precision).toBe(1);
    expect(skill.pairMetrics.recall).toBe(1);
    expect(skill.pairMetrics.fp).toBe(0);
    expect(skill.pairMetrics.fn).toBe(0);
    expect(skill.pathExactMatches).toBe(skill.corpusSize);
    expect(skill.duplicateSuppression.newInjectionOnRepeat).toBe(false);
    expect(skill.cases.find((c) => c.path === "src/edited.ts")?.triggered).toEqual(["ts-only"]);
    expect(skill.cases.find((c) => c.path === "src/generated.ts")?.triggered).toEqual(["ts-only"]);
    expect(skill.cases.find((c) => c.path === "src/widget.tsx")?.triggered).toEqual([]);
    expect(skill.ruleMatcherMetrics.precision).toBe(1);
    expect(skill.ruleMatcherMetrics.recall).toBe(1);
  });

  it("memory recall measures both the deterministic local path and a scripted BM25 selector proxy", () => {
    const memory = report.results.memoryRecall;
    expect(memory.corpus).toEqual({ notes: 10, queries: 12 });
    expect(memory.localOverlap.providerCalls).toBe(0);
    expect(memory.localOverlap.pairMetrics.recall).toBe(1);
    expect(memory.localOverlap.pairMetrics.precision ?? 0).toBeGreaterThan(0.3);
    expect(memory.localOverlap.pairMetrics.precision ?? 1).toBeLessThan(1);
    expect(memory.localOverlap.falseRecallQueries).toEqual([]);
    expect(memory.localOverlap.falsePositivePairs).toBeGreaterThan(0);
    expect(memory.scriptedBm25.providerCalls).toBe(12);
    expect(memory.scriptedBm25.pairMetrics.recall ?? 0).toBeGreaterThanOrEqual(0.8);
    expect(memory.scriptedBm25.pairMetrics.precision ?? 0).toBeGreaterThan(0.4);
    expect(memory.scriptedBm25.falseRecallQueries).toEqual([]);
    expect(memory.localOverlap.description).toMatch(/deterministic/i);
    expect(memory.scriptedBm25.description).toMatch(/not production model accuracy/i);
  });

  it("stall ablation covers every detector variant with no healthy false positives and real-Session agreement", () => {
    const stall = report.results.stallAblation;
    const baseline = stall.variants.find((v) => v.variantId === "baseline")!;
    expect(baseline).toMatchObject({ truePositive: 7, falseNegative: 0, trueNegative: 4, falsePositive: 0 });
    expect(stall.integration.scenariosRun).toBe(3);
    expect(stall.integration.mismatches).toEqual([]);
    expect(stall.integration.realSessionVerified).toBe(true);
    for (const verdict of stall.detectorVerdicts) {
      expect(verdict.dead).toBe(false);
      expect(verdict.lostTruePositives.length).toBeGreaterThan(0);
    }
    const lost = Object.fromEntries(stall.detectorVerdicts.map((v) => [v.variantId, v.lostTruePositives]));
    expect(lost["no-no-progress-policy"]).toContain("no-durable-progress-spin");
    expect(lost["no-no-exploration-policy"]).toContain("exploration-marathon");
    expect(lost["no-plan-stall-policy"]).toContain("plan-stall");
    expect(lost["no-reworded-spin-policy"]).toContain("reworded-spin");
    expect(lost["no-wind-down-policy"]).toContain("budget-winddown");
    expect(lost["no-doom-loop-detector"]).toContain("doom-loop");
  });

  it("complexity threshold ablation shows measurable behavior changes for every kept threshold", () => {
    const complexity = report.results.complexityAblation;
    expect(complexity.verdict.deadThresholds).toEqual([]);
    expect(complexity.verdict.keptThresholds).toHaveLength(5);
    expect(complexity.thresholds.variants.map((v) => v.fraction)).toEqual([0.8, 0.85, 0.9, 0.92, 0.95]);
    const fractions = complexity.thresholds.variants;
    expect(new Set(fractions.map((v) => v.hardTrigger)).size).toBe(5);
    expect(new Set(fractions.map((v) => v.compactions)).size).toBeGreaterThan(1);
    expect(fractions.every((v) => v.finalTurnSurvived)).toBe(true);
    expect(complexity.keepRecent.crossoverWindow).toBe(53334);
    expect(complexity.keepRecent.floorAt32k.tailTokensWithFloor).toBeGreaterThan(complexity.keepRecent.floorAt32k.tailTokensRatioOnly);
    const ratios = complexity.keepRecent.ratiosAt128k;
    expect(ratios.map((r) => r.ratio)).toEqual([0.1, 0.15, 0.2, 0.25]);
    expect(new Set(ratios.map((r) => r.keptTailTokens)).size).toBe(4);
    expect(complexity.checkpoint.generationCap).toBe(4);
    expect(complexity.checkpoint.resetObserved).toBe(true);
    expect(complexity.ttl.warmCases.some((c) => c.warm)).toBe(true);
    expect(complexity.ttl.warmCases.some((c) => !c.warm)).toBe(true);
    expect(complexity.ttl.wasteCases.map((w) => w.cause)).toEqual(["unknown", "idle_expiry"]);
  });

  it("model-family prompt fixtures and offline cache-breakpoint layout are deterministic; online metrics stay pending", () => {
    const family = report.results.modelFamilyAndCache;
    expect(family.prompts.families.map((f) => f.family)).toEqual(["anthropic", "gpt", "kimi", "gemini", "generic"]);
    expect(family.prompts.families.every((f) => f.detectedFamily === f.family)).toBe(true);
    expect(family.prompts.families.every((f) => f.expectedTokensPresent && f.missingTokens.length === 0)).toBe(true);
    expect(family.prompts.families.every((f) => f.withinStaticBudget)).toBe(true);
    expect(family.prompts.allFamiliesDistinct).toBe(true);
    expect(family.prompts.templateOverride).toEqual({ replaced: true, fallback: true });
    expect(family.cacheBreakpoints.calls.length).toBe(3);
    expect(family.cacheBreakpoints.systemPromptHashStableAcrossTurns).toBe(true);
    expect(family.cacheBreakpoints.toolsHashStableAcrossTurns).toBe(true);
    expect(family.cacheBreakpoints.breakpointCapRespected).toBe(true);
    expect(family.cacheBreakpoints.fixedBreakpointLayoutStable).toBe(true);
    expect(family.pendingOnline.status).toBe("pending_user_quota_authorization");
    expect(report.networkCalls).toBe(0);
    expect(report.pendingOnline.map((p) => p.id)).toContain("4.2-real-api-cache-read");
  });

  it("renders the consolidated markdown report with explicit pending-online list", () => {
    const md = formatOfflineReportMarkdown(report);
    expect(md).toContain("# Peer-alignment offline evaluation report");
    expect(md).toContain("Skill path-trigger accuracy");
    expect(md).toContain("Memory recall precision/recall/false recall");
    expect(md).toContain("Stall detection ablation");
    expect(md).toContain("Compaction complexity thresholds");
    expect(md).toContain("Model-family prompt variants and offline cache-breakpoint structure");
    expect(md).toContain("Pending online runs");
    expect(md).toContain("pending_user_quota_authorization");
    expect(md).toContain("no paid API calls");
  });
});
