/** Aggregated offline evaluation report (JSON + Markdown). */
import { type ComplexityAblationResult, runComplexityAblation } from "./complexityAblation.js";
import { type MemoryRecallEvalResult, runMemoryRecallEval } from "./memoryRecallEval.js";
import { type ModelFamilyOfflineResult, runModelFamilyOfflineEval } from "./modelFamilyEval.js";
import { runSkillPathEval, type SkillPathEvalResult } from "./skillPathEval.js";
import { runStallAblation, type StallAblationResult } from "./stallAblation.js";

export interface PendingOnlineItem {
  id: string;
  status: "pending_user_quota_authorization";
  reason: string;
  metrics: string[];
  command: string;
}

export interface OfflineEvalReport {
  schemaVersion: 1;
  generatedAt: string;
  mode: "offline-deterministic";
  networkCalls: 0;
  environment: { node: string; platform: string };
  results: {
    skillPathTrigger: SkillPathEvalResult;
    memoryRecall: MemoryRecallEvalResult;
    stallAblation: StallAblationResult;
    complexityAblation: ComplexityAblationResult;
    modelFamilyAndCache: ModelFamilyOfflineResult;
  };
  pendingOnline: PendingOnlineItem[];
  reproducibleCommands: string[];
}

export async function runOfflineEvaluations(): Promise<OfflineEvalReport> {
  const skillPathTrigger = await runSkillPathEval();
  const memoryRecall = await runMemoryRecallEval();
  const stallAblation = await runStallAblation();
  const complexityAblation = await runComplexityAblation();
  const modelFamilyAndCache = await runModelFamilyOfflineEval();
  const onlineCommand =
    "CODEPILOT_EVAL_MATRIX=1 LLM_MODELS=claude-sonnet-4,gpt-5.4,kimi-k2,gemini-2.5-pro EVAL_REPETITIONS=5 EVAL_VARIANTS=baseline corepack pnpm --filter @codepilot/evals eval:matrix";
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    mode: "offline-deterministic",
    networkCalls: 0,
    environment: { node: process.version, platform: `${process.platform}/${process.arch}` },
    results: { skillPathTrigger, memoryRecall, stallAblation, complexityAblation, modelFamilyAndCache },
    pendingOnline: [
      {
        id: "t0.5-real-model-baseline",
        status: "pending_user_quota_authorization",
        reason: "Real-model pass@k, steps, cost, and task quality need user quota authorization; no paid API calls were made.",
        metrics: ["pass@1/pass@k", "steps", "promptTokens", "cacheReadTokens", "costUsd"],
        command: onlineCommand,
      },
      {
        id: "4.2-model-family-evals",
        status: "pending_user_quota_authorization",
        reason:
          "Per-family prompt quality needs real outputs from each provider/model family; offline fixtures only prove prompt selection and budget invariants.",
        metrics: ["per-family pass@k", "per-family steps", "per-family cacheHitRate"],
        command: onlineCommand,
      },
      {
        id: "4.2-real-api-cache-read",
        status: "pending_user_quota_authorization",
        reason:
          "cache_read/cache_write token reports must come from provider usage events on real API calls; offline checks cover deterministic breakpoint layout and prefix stability.",
        metrics: ["cacheReadTokens", "cacheWriteTokens", "cacheHitRate", "real prefix-cache hit behavior"],
        command: onlineCommand,
      },
    ],
    reproducibleCommands: [
      "corepack pnpm --filter @codepilot/evals test",
      "corepack pnpm --filter @codepilot/evals eval:offline:test",
      "corepack pnpm --filter @codepilot/evals eval:offline",
      "corepack pnpm --filter @codepilot/evals typecheck",
      "corepack pnpm -r typecheck",
      "corepack pnpm exec biome check packages/evals packages/memory/test/memoryLifecycle.test.ts",
      "node scripts/check-gates.mjs",
    ],
  };
}

const pct = (value: number | null): string => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);

function formatComplexity(result: ComplexityAblationResult): string[] {
  const lines = [
    "## Compaction complexity thresholds",
    "",
    `Window=${result.thresholds.window}, maxOutputTokens=${result.thresholds.maxOutputTokens}, turns=${result.thresholds.turns}`,
    "",
    "| fraction | hardTrigger | softTrigger | compactions | summary calls | first compaction turn | peak/trigger | final tokens | final turn survived |",
    "|---:|---:|---:|---:|---:|---:|---:|---:|---|",
    ...result.thresholds.variants.map(
      (v) =>
        `| ${v.fraction} | ${v.hardTrigger} | ${v.softTrigger} | ${v.compactions} | ${v.summaryCalls} | ${v.firstCompactionTurn ?? "n/a"} | ${v.peakOverTriggerRatio} | ${v.finalTokens} | ${v.finalTurnSurvived} |`,
    ),
    "",
    `Keep-recent: ratio=${result.keepRecent.defaultRatio}, floor=${result.keepRecent.floorTokens}, crossoverWindow=${result.keepRecent.crossoverWindow}`,
    "",
    "| window | ratio tokens | effective keep | floor dominates |",
    "|---:|---:|---:|---|",
    ...result.keepRecent.windows.map((w) => `| ${w.window} | ${w.ratioTokens} | ${w.effectiveTokens} | ${w.floorDominates} |`),
    "",
    "| ratio @128k | keepRecentTokens | tail tokens | total tokens after | final turn survived |",
    "|---:|---:|---:|---:|---|",
    ...result.keepRecent.ratiosAt128k.map(
      (r) => `| ${r.ratio} | ${r.keepRecentTokens} | ${r.keptTailTokens} | ${r.totalTokensAfter} | ${r.finalTurnSurvived} |`,
    ),
    "",
    `Floor check @32k: withFloor=${result.keepRecent.floorAt32k.withFloor} (tail ${result.keepRecent.floorAt32k.tailTokensWithFloor}), ratioOnly=${result.keepRecent.floorAt32k.ratioOnly} (tail ${result.keepRecent.floorAt32k.tailTokensRatioOnly}).`,
    `Checkpoint cap=${result.checkpoint.generationCap}, generations=[${result.checkpoint.generations.join(", ")}], inputChars=[${result.checkpoint.summariserInputChars.join(", ")}], resetObserved=${result.checkpoint.resetObserved}.`,
    `TTL: claude5m=${result.ttl.claude5mMs}ms, claude1h=${result.ttl.claude1hMs}ms, gpt=${result.ttl.gptMs}; warmFraction=${result.ttl.warmFraction}; minSavingsUSD=${result.ttl.minSavingsUsd}.`,
    `Verdict: kept=[${result.verdict.keptThresholds.join(", ")}], dead=[${result.verdict.deadThresholds.join(", ") || "none"}]. ${result.verdict.summary}`,
  ];
  return lines;
}

export function formatOfflineReportMarkdown(report: OfflineEvalReport): string {
  const { skillPathTrigger: skill, memoryRecall: memory, stallAblation: stall, modelFamilyAndCache: family } = report.results;
  const lines: string[] = [
    `# Peer-alignment offline evaluation report (${report.generatedAt})`,
    "",
    `Mode: **${report.mode}**; network calls: **${report.networkCalls}**; environment: ${report.environment.node} ${report.environment.platform}.`,
    "",
    "## Skill path-trigger accuracy (real Session read/write/edit operations)",
    "",
    `Corpus: ${skill.corpusSize} files, ${skill.pairMetrics.actual} expected (path,skill) pairs.`,
    `Pair metrics: precision=${pct(skill.pairMetrics.precision)}, recall=${pct(skill.pairMetrics.recall)}, F1=${pct(skill.pairMetrics.f1)}, FP=${skill.pairMetrics.fp}, FN=${skill.pairMetrics.fn}.`,
    `Path-level exact matches: ${skill.pathExactMatches}/${skill.corpusSize} (${pct(skill.pathAccuracy)}). False positives: ${skill.falsePositives.length}; false negatives: ${skill.falseNegatives.length}.`,
    `Duplicate re-read: new injection=${skill.duplicateSuppression.newInjectionOnRepeat}, cached tool result repeats earlier notice=${skill.duplicateSuppression.cachedToolResultRepeatsNotice}.`,
    `Production glob matcher agreement: tp=${skill.ruleMatcherMetrics.tp}, fp=${skill.ruleMatcherMetrics.fp}, fn=${skill.ruleMatcherMetrics.fn}.`,
    "",
    "## Memory recall precision/recall/false recall",
    "",
    `Corpus: ${memory.corpus.notes} notes, ${memory.corpus.queries} labelled queries.`,
    `- localOverlap: precision=${pct(memory.localOverlap.pairMetrics.precision)}, recall=${pct(memory.localOverlap.pairMetrics.recall)}, F1=${pct(memory.localOverlap.pairMetrics.f1)}, FP pairs=${memory.localOverlap.falsePositivePairs}, false-recall queries=${memory.localOverlap.falseRecallQueries.length}, provider calls=${memory.localOverlap.providerCalls}.`,
    `- scriptedBm25: precision=${pct(memory.scriptedBm25.pairMetrics.precision)}, recall=${pct(memory.scriptedBm25.pairMetrics.recall)}, F1=${pct(memory.scriptedBm25.pairMetrics.f1)}, FP pairs=${memory.scriptedBm25.falsePositivePairs}, false-recall queries=${memory.scriptedBm25.falseRecallQueries.length}, provider calls=${memory.scriptedBm25.providerCalls}.`,
    `- ${memory.localOverlap.description}`,
    `- ${memory.scriptedBm25.description}`,
    "",
    "## Stall detection ablation (real Session loop corpus)",
    "",
    `Scenarios: ${stall.scenarios.length} (${stall.scenarios.filter((s) => s.expected !== "none").length} positive, ${stall.scenarios.filter((s) => s.expected === "none").length} healthy/no-stall).`,
    "",
    "| variant | TP | FN | TN | FP | detection rate | lost vs baseline |",
    "|---|---:|---:|---:|---:|---:|---|",
    ...stall.variants.map(
      (v) =>
        `| ${v.variantId} | ${v.truePositive} | ${v.falseNegative} | ${v.trueNegative} | ${v.falsePositive} | ${pct(v.detectionRate)} | ${v.lostTruePositives.join(", ") || "-"} |`,
    ),
    "",
    "| ablation | lost baseline detections | dead? | note |",
    "|---|---|---|---|",
    ...stall.detectorVerdicts.map((v) => `| ${v.variantId} | ${v.lostTruePositives.join(", ") || "-"} | ${v.dead} | ${v.note} |`),
    "",
    `Real-Session integration check: ${stall.integration.scenariosRun}/${stall.scenarios.length} scenarios replayed through a real Session loop, mismatches=${stall.integration.mismatches.length}, verified=${stall.integration.realSessionVerified}.`,
    "",
    `Summary: ${stall.summary}`,
    "",
    ...formatComplexity(report.results.complexityAblation),
    "",
    "## Model-family prompt variants and offline cache-breakpoint structure",
    "",
    "| family | model | delta chars | expected tokens present | static prefix chars | within budget | shared prefix with generic |",
    "|---|---|---:|---|---:|---|---:|",
    ...family.prompts.families.map(
      (f) =>
        `| ${f.family} | ${f.model} | ${f.modelInstructionsChars} | ${f.expectedTokensPresent} | ${f.staticPrefixChars} | ${f.withinStaticBudget} | ${f.sharedPrefixCharsWithGeneric} |`,
    ),
    "",
    `All non-generic family deltas distinct: ${family.prompts.allFamiliesDistinct}; template override=${family.prompts.templateOverride.replaced}, fallback=${family.prompts.templateOverride.fallback}.`,
    `Cache-breakpoint fixture (${family.cacheBreakpoints.model}): systemPrompt hash stable across turns=${family.cacheBreakpoints.systemPromptHashStableAcrossTurns}, tools hash stable=${family.cacheBreakpoints.toolsHashStableAcrossTurns}, cap respected=${family.cacheBreakpoints.breakpointCapRespected}, max breakpoints=${family.cacheBreakpoints.maxBreakpointCount}, fixed layout stable=${family.cacheBreakpoints.fixedBreakpointLayoutStable}.`,
    "",
    "## Pending online runs (not executed; no paid API calls)",
    "",
    ...report.pendingOnline.map((p) => `- **${p.id}**: ${p.status} — ${p.reason} Metrics: ${p.metrics.join(", ")}. Command: \`${p.command}\``),
    "",
    "## Reproducible commands",
    "",
    ...report.reproducibleCommands.map((c) => `- \`${c}\``),
    "",
  ];
  return lines.join("\n");
}
