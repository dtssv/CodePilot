/** Offline ablation of compaction geometry, keep-recent, checkpoint, and cache TTL thresholds. */

import { analyzeCacheWaste, DEFAULT_CACHE_TTL_MS } from "@codepilot/context/cacheStats.js";
import { CACHE_WARM_MIN_SAVINGS_USD, CACHE_WARM_TTL_FRACTION, cacheTtlMs, decideCacheWarm } from "@codepilot/context/cacheWarmer.js";
import {
  compact,
  compactionGeometry,
  defaultKeepRecentTokens,
  estimateEventTokens,
  KEEP_RECENT_TOKENS_RATIO,
  MIN_KEEP_RECENT_TOKENS,
} from "@codepilot/context/compaction.js";
import type { ChatProvider, Event, StreamEvent } from "@codepilot/core";
import { roundMetric } from "./metrics.js";

type StreamOptions = Parameters<ChatProvider["stream"]>[0];

const DEFAULT_FILLER_WORDS = 1334;
/** Deterministic estimator: never depends on the process-wide BPE tokenizer. */
const est = (text: string): number => Math.ceil(text.length / 4);

function filler(words = DEFAULT_FILLER_WORDS): string {
  return "word ".repeat(words);
}

function message(id: string, role: "user" | "assistant", text: string): Event {
  return { type: "message", id, role, content: [{ type: "text", text }] } as Event;
}

function buildTrajectory(turns: number, words = DEFAULT_FILLER_WORDS): Event[] {
  const pad = filler(words);
  const events: Event[] = [];
  for (let i = 0; i < turns; i++) {
    const suffix = i === turns - 1 ? " FINAL_TURN_KEEP_MARKER" : "";
    events.push(message(`u${i}`, "user", `TURN_${i} REQUEST${suffix}\n${pad}`));
    events.push(message(`a${i}`, "assistant", `TURN_${i} ANSWER${suffix}\n${pad}`));
  }
  return events;
}

function summaryReply(): string {
  return [
    "## Goals",
    "- continue",
    "## Concepts",
    "- (none)",
    "## Key files",
    "- (none)",
    "## Errors",
    "- (none)",
    "## Done",
    "- (none)",
    "## Pending",
    "- (none)",
    "## Current",
    "- (none)",
    "## Up next",
    "- (none)",
    "## Critical",
    "- retained checkpoint",
  ].join("\n");
}

class CountingSummarizer implements ChatProvider {
  readonly name = "counting-summarizer";
  readonly defaultModel = "mock-model";
  readonly smallModel = "mock-model";
  calls = 0;
  inputs: string[] = [];

  async *stream(opts: StreamOptions): AsyncIterable<StreamEvent> {
    this.calls += 1;
    const text = opts.messages.flatMap((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : []))).join("\n");
    this.inputs.push(text);
    yield { kind: "text_delta", messageId: `sum_${this.calls}`, text: summaryReply() };
    yield { kind: "done", finishReason: "stop" };
  }
}

function hasMarker(events: readonly Event[], marker: string): boolean {
  return events.some((e) => e.type === "message" && e.content.some((b) => b.type === "text" && b.text.includes(marker)));
}

export interface ThresholdVariantResult {
  fraction: number;
  hardTrigger: number;
  softTrigger: number;
  outputReserve: number;
  compactions: number;
  summaryCalls: number;
  firstCompactionTurn: number | null;
  peakTokens: number;
  finalTokens: number;
  peakOverTriggerRatio: number;
  finalTurnSurvived: boolean;
}

export interface ThresholdAblation {
  window: number;
  maxOutputTokens: number;
  turns: number;
  variants: ThresholdVariantResult[];
}

export interface KeepRecentWindowRow {
  window: number;
  ratioTokens: number;
  floorTokens: number;
  effectiveTokens: number;
  floorDominates: boolean;
}

export interface KeepRecentRatioRow {
  ratio: number;
  keepRecentTokens: number;
  keptTailEvents: number;
  keptTailTokens: number;
  totalTokensAfter: number;
  finalTurnSurvived: boolean;
}

export interface KeepRecentAblation {
  defaultRatio: number;
  floorTokens: number;
  crossoverWindow: number;
  windows: KeepRecentWindowRow[];
  ratiosAt128k: KeepRecentRatioRow[];
  floorAt32k: { withFloor: number; ratioOnly: number; tailTokensWithFloor: number; tailTokensRatioOnly: number };
}

export interface CheckpointAblation {
  generationCap: number;
  generations: number[];
  summariserInputChars: number[];
  resetObserved: boolean;
}

export interface TtlAblation {
  claude5mMs: number | null;
  claude1hMs: number | null;
  gptMs: number | null;
  warmFraction: number;
  minSavingsUsd: number;
  warmCases: Array<{ prefixTokens: number; continuationProbability: number; warm: boolean; delayMs: number; expectedSavingsUsd: number }>;
  wasteCases: Array<{ gapMs: number; cause: string; wastedTokens: number }>;
  defaultWasteTtlMs: number;
}

export interface ComplexityAblationResult {
  thresholds: ThresholdAblation;
  keepRecent: KeepRecentAblation;
  checkpoint: CheckpointAblation;
  ttl: TtlAblation;
  verdict: {
    deadThresholds: string[];
    keptThresholds: string[];
    summary: string;
  };
}

async function runThresholdSimulation(fraction: number, window: number, maxOutputTokens: number, turns: number): Promise<ThresholdVariantResult> {
  const geometry = compactionGeometry({ window, thresholdFraction: fraction, maxOutputTokens });
  let events: Event[] = [];
  let compactions = 0;
  let summaryCalls = 0;
  let firstCompactionTurn: number | null = null;
  let peakTokens = 0;
  for (let turn = 0; turn < turns; turn++) {
    const suffix = turn === turns - 1 ? " FINAL_TURN_KEEP_MARKER" : "";
    events = [
      ...events,
      message(`u_sim_${turn}`, "user", `TURN_${turn} REQUEST${suffix}\n${filler()}`),
      message(`a_sim_${turn}`, "assistant", `TURN_${turn} ANSWER${suffix}\n${filler()}`),
    ];
    const tokens = estimateEventTokens(events, est);
    peakTokens = Math.max(peakTokens, tokens);
    if (tokens < geometry.hardTrigger) continue;
    const summarizer = new CountingSummarizer();
    const result = await compact(events, {
      contextWindow: geometry.hardTrigger,
      keepRecentTokens: defaultKeepRecentTokens(window),
      estimateTokens: est,
      summariser: summarizer,
      summaryModel: "mock-model",
    });
    if (result.events !== events) {
      events = result.events;
      compactions += 1;
      summaryCalls += summarizer.calls;
      firstCompactionTurn ??= turn;
    }
  }
  const finalTokens = estimateEventTokens(events, est);
  return {
    fraction,
    hardTrigger: geometry.hardTrigger,
    softTrigger: geometry.softTrigger,
    outputReserve: geometry.outputReserve,
    compactions,
    summaryCalls,
    firstCompactionTurn,
    peakTokens,
    finalTokens,
    peakOverTriggerRatio: roundMetric(peakTokens / geometry.hardTrigger) ?? 0,
    finalTurnSurvived: hasMarker(events, "FINAL_TURN_KEEP_MARKER"),
  };
}

async function runKeepRecentEval(trajectory: readonly Event[]): Promise<KeepRecentAblation> {
  const windows = [16_000, 32_000, 48_000, 53_333, 64_000, 128_000, 200_000].map((window) => {
    const ratioTokens = Math.floor(window * KEEP_RECENT_TOKENS_RATIO);
    const floorTokens = MIN_KEEP_RECENT_TOKENS;
    const effectiveTokens = defaultKeepRecentTokens(window);
    return { window, ratioTokens, floorTokens, effectiveTokens, floorDominates: ratioTokens < floorTokens };
  });

  const ratiosAt128k: KeepRecentRatioRow[] = [];
  const baseTokens = estimateEventTokens(trajectory, est);
  for (const ratio of [0.1, 0.15, 0.2, 0.25]) {
    const keepRecentTokens = Math.max(MIN_KEEP_RECENT_TOKENS, Math.floor(128_000 * ratio));
    const summarizer = new CountingSummarizer();
    const result = await compact(trajectory, {
      contextWindow: Math.floor(baseTokens * 0.9),
      keepRecentTokens,
      estimateTokens: est,
      summariser: summarizer,
      summaryModel: "mock-model",
      force: true,
    });
    const tailStart = result.events.findIndex((e) => e.type !== "compaction");
    const tail = result.events.slice(Math.max(0, tailStart));
    ratiosAt128k.push({
      ratio,
      keepRecentTokens,
      keptTailEvents: tail.length,
      keptTailTokens: estimateEventTokens(tail, est),
      totalTokensAfter: estimateEventTokens(result.events, est),
      finalTurnSurvived: hasMarker(result.events, "FINAL_TURN_KEEP_MARKER"),
    });
  }

  const withFloor = defaultKeepRecentTokens(32_000);
  const ratioOnly = Math.floor(32_000 * KEEP_RECENT_TOKENS_RATIO);
  const smallTrajectory = buildTrajectory(80, 200);
  const smallBaseTokens = estimateEventTokens(smallTrajectory, est);
  const runFloor = await compact(smallTrajectory, {
    contextWindow: Math.floor(smallBaseTokens * 0.9),
    keepRecentTokens: withFloor,
    estimateTokens: est,
    summariser: new CountingSummarizer(),
    summaryModel: "mock-model",
    force: true,
  });
  const runRatioOnly = await compact(smallTrajectory, {
    contextWindow: Math.floor(smallBaseTokens * 0.9),
    keepRecentTokens: ratioOnly,
    estimateTokens: est,
    summariser: new CountingSummarizer(),
    summaryModel: "mock-model",
    force: true,
  });
  const tailFrom = (events: readonly Event[]): Event[] => {
    const start = events.findIndex((e) => e.type !== "compaction");
    return events.slice(Math.max(0, start));
  };
  return {
    defaultRatio: KEEP_RECENT_TOKENS_RATIO,
    floorTokens: MIN_KEEP_RECENT_TOKENS,
    crossoverWindow: Math.ceil(MIN_KEEP_RECENT_TOKENS / KEEP_RECENT_TOKENS_RATIO),
    windows,
    ratiosAt128k,
    floorAt32k: {
      withFloor,
      ratioOnly,
      tailTokensWithFloor: estimateEventTokens(tailFrom(runFloor.events), est),
      tailTokensRatioOnly: estimateEventTokens(tailFrom(runRatioOnly.events), est),
    },
  };
}

async function runCheckpointChain(): Promise<CheckpointAblation> {
  const summarizer = new CountingSummarizer();
  let events: Event[] = [];
  for (let i = 0; i < 8; i++) {
    events.push(message(`cp_u${i}`, "user", `CHECKPOINT_ROUND_A_${i} ${filler()}`));
    events.push(message(`cp_a${i}`, "assistant", `CHECKPOINT_ROUND_A_${i} ${filler()}`));
  }
  const generations: number[] = [];
  const summariserInputChars: number[] = [];
  for (let round = 0; round < 6; round++) {
    const result = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      summariser: summarizer,
      summaryModel: "mock-model",
      force: true,
    });
    const head = result.events.find((e) => e.type === "compaction") as (Extract<Event, { type: "compaction" }> & { generation?: number }) | undefined;
    generations.push(head?.generation ?? 1);
    summariserInputChars.push(summarizer.inputs.at(-1)?.length ?? 0);
    events = [...result.events];
    for (let i = 0; i < 4; i++) {
      events.push(message(`cp_${round}_u${i}`, "user", `CHECKPOINT_ROUND_${round + 1}_${i} ${filler()}`));
      events.push(message(`cp_${round}_a${i}`, "assistant", `CHECKPOINT_ROUND_${round + 1}_${i} ${filler()}`));
    }
  }
  const generationCap = Math.max(...generations);
  const firstReset = generations.findIndex((g, i) => i > 0 && g < generations[i - 1]!);
  return {
    generationCap,
    generations,
    summariserInputChars,
    resetObserved: generations[0] === 1 && firstReset > 0 && generations[firstReset] === 1,
  };
}

function runTtlEval(): TtlAblation {
  const warmCases = [500, 2_000, 50_000, 200_000].map((prefixTokens) => {
    const decision = decideCacheWarm({
      model: "claude-sonnet-4-5",
      ttlMs: cacheTtlMs("claude-sonnet-4-5"),
      prefixTokens,
      continuationProbability: 0.3,
      replayWouldDiffer: false,
    });
    return {
      prefixTokens,
      continuationProbability: 0.3,
      warm: decision.warm,
      delayMs: decision.delayMs,
      expectedSavingsUsd: roundMetric(decision.expectedSavingsUSD, 6) ?? 0,
    };
  });
  const turn = (at: number, input: number) => ({ at, model: "claude-sonnet-4-5", input, cacheRead: 0 });
  const wasteCases = [DEFAULT_CACHE_TTL_MS - 1, DEFAULT_CACHE_TTL_MS + 1].map((gapMs) => {
    const report = analyzeCacheWaste([turn(0, 10_000), turn(gapMs, 10_000)], DEFAULT_CACHE_TTL_MS);
    const miss = report.misses.find((m) => m.turnIndex === 1);
    return { gapMs, cause: miss?.cause ?? "none", wastedTokens: report.wastedTokens };
  });
  return {
    claude5mMs: cacheTtlMs("claude-sonnet-4-5") ?? null,
    claude1hMs: cacheTtlMs("claude-sonnet-4-5", "1h") ?? null,
    gptMs: cacheTtlMs("gpt-5") ?? null,
    warmFraction: CACHE_WARM_TTL_FRACTION,
    minSavingsUsd: CACHE_WARM_MIN_SAVINGS_USD,
    warmCases,
    wasteCases,
    defaultWasteTtlMs: DEFAULT_CACHE_TTL_MS,
  };
}

export async function runComplexityAblation(): Promise<ComplexityAblationResult> {
  const window = 32_000;
  const maxOutputTokens = 1024;
  const turns = 40;
  const fractions = [0.8, 0.85, 0.9, 0.92, 0.95];
  const variants: ThresholdVariantResult[] = [];
  for (const fraction of fractions) {
    variants.push(await runThresholdSimulation(fraction, window, maxOutputTokens, turns));
  }
  const trajectory = buildTrajectory(40);
  const keepRecent = await runKeepRecentEval(trajectory);
  const checkpoint = await runCheckpointChain();
  const ttl = runTtlEval();
  const deadThresholds: string[] = [];
  const keptThresholds: string[] = [];
  if (new Set(variants.map((v) => `${v.compactions}:${v.firstCompactionTurn}:${v.finalTokens}`)).size > 1)
    keptThresholds.push("compactionThreshold (0.92 default)");
  else deadThresholds.push("compactionThreshold (0.92 default)");
  if (new Set(keepRecent.windows.map((w) => w.effectiveTokens)).size > 1) keptThresholds.push("KEEP_RECENT_TOKENS_RATIO (0.15)");
  else deadThresholds.push("KEEP_RECENT_TOKENS_RATIO (0.15)");
  if (keepRecent.floorAt32k.tailTokensWithFloor !== keepRecent.floorAt32k.tailTokensRatioOnly) keptThresholds.push("MIN_KEEP_RECENT_TOKENS (8k floor)");
  else deadThresholds.push("MIN_KEEP_RECENT_TOKENS (8k floor)");
  if (checkpoint.resetObserved) keptThresholds.push("SUMMARY_GENERATION_CAP (4)");
  else deadThresholds.push("SUMMARY_GENERATION_CAP (4)");
  if (ttl.warmCases.some((c) => c.warm) && ttl.warmCases.some((c) => !c.warm) && ttl.claude1hMs !== ttl.claude5mMs) {
    keptThresholds.push("cache TTL / warm threshold");
  } else {
    deadThresholds.push("cache TTL / warm threshold");
  }
  return {
    thresholds: { window, maxOutputTokens, turns, variants },
    keepRecent,
    checkpoint,
    ttl,
    verdict: {
      deadThresholds,
      keptThresholds,
      summary:
        deadThresholds.length === 0
          ? "Every evaluated threshold changed measured behavior or cost in at least one deterministic trajectory; none is dead."
          : `Thresholds with no measured effect in this corpus: ${deadThresholds.join(", ")}.`,
    },
  };
}
