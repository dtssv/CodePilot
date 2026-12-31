/** Deterministic model-family prompt variants and offline cache-breakpoint structure checks. */
import { createHash } from "node:crypto";
import { reconstructAnthropicCacheBreakpoints } from "@codepilot/core";
import {
  buildSystemPrompt,
  builtinFamilyInstructions,
  detectModelFamily,
  type ModelFamily,
  resolveModelInstructions,
  staticPrefixBudget,
} from "@codepilot/system-prompt";
import { ScriptedProvider } from "./scriptedProvider.js";
import { createTempWorkspace, openOfflineSession } from "./workspace.js";

export interface PromptFamilyFixture {
  family: ModelFamily;
  model: string;
  expectedDeltaIncludes: string[];
}

export const PROMPT_FAMILY_FIXTURES: readonly PromptFamilyFixture[] = [
  { family: "anthropic", model: "claude-sonnet-4", expectedDeltaIncludes: ["independent tool calls", "cached system prefix"] },
  { family: "gpt", model: "gpt-5.4", expectedDeltaIncludes: ["apply_patch", "tool schema"] },
  { family: "kimi", model: "kimi-k2", expectedDeltaIncludes: ["declared argument object", "XML"] },
  { family: "gemini", model: "gemini-2.5-pro", expectedDeltaIncludes: ["advertised tool names", "markdown fences"] },
  { family: "generic", model: "mock-model", expectedDeltaIncludes: [] },
];

const FIXED_CONTEXT = {
  cwd: "/repo/eval-fixture",
  memory: {},
  toolNames: ["read_file", "edit_file", "apply_patch", "bash"],
  mode: "agent" as const,
  outputStyle: "concise" as const,
  contextWindow: 200_000,
};

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function commonPrefixLength(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i += 1;
  return i;
}

export interface PromptFamilyRow {
  family: ModelFamily;
  model: string;
  detectedFamily: ModelFamily;
  delta: string | null;
  expectedTokensPresent: boolean;
  missingTokens: string[];
  staticPrefixChars: number;
  staticPrefixHash: string;
  modelInstructionsChars: number;
  totalSectionTokens: number;
  withinStaticBudget: boolean;
  sharedPrefixCharsWithGeneric: number;
}

export interface ModelFamilyPromptEval {
  families: PromptFamilyRow[];
  allFamiliesDistinct: boolean;
  templateOverride: { replaced: boolean; fallback: boolean };
  maxStaticPrefixChars: number;
}

export interface CacheBreakpointCallMetrics {
  callIndex: number;
  systemPromptChars: number;
  systemBlockCount: number;
  systemHash: string;
  toolsHash: string;
  breakpointCount: number;
  breakpointCap: number;
  systemIndexes: number[];
  toolIndex: number | null;
  historyBreakpointCount: number;
  runtimeNoteCount: number;
}

export interface CacheBreakpointEval {
  model: string;
  calls: CacheBreakpointCallMetrics[];
  systemPromptHashStableAcrossTurns: boolean;
  toolsHashStableAcrossTurns: boolean;
  breakpointCapRespected: boolean;
  maxBreakpointCount: number;
  fixedBreakpointLayoutStable: boolean;
}

export interface ModelFamilyOfflineResult {
  prompts: ModelFamilyPromptEval;
  cacheBreakpoints: CacheBreakpointEval;
  pendingOnline: {
    status: string;
    reason: string;
    metricsRequiringRealApi: string[];
    command: string;
    env: string[];
  };
}

export async function runModelFamilyPromptEval(): Promise<ModelFamilyPromptEval> {
  const rows: PromptFamilyRow[] = [];
  let genericPrefix = "";
  for (const fixture of PROMPT_FAMILY_FIXTURES) {
    const delta = resolveModelInstructions({ model: fixture.model }) ?? null;
    const built = await buildSystemPrompt({
      ...FIXED_CONTEXT,
      model: fixture.model,
      modelInstructions: delta ?? undefined,
    });
    const missingTokens = fixture.expectedDeltaIncludes.filter((t) => !(delta ?? "").toLowerCase().includes(t.toLowerCase()));
    const totalSectionTokens = built.sections?.reduce((sum, s) => sum + s.tokens, 0) ?? 0;
    if (fixture.family === "generic") genericPrefix = built.staticPrefix;
    rows.push({
      family: fixture.family,
      model: fixture.model,
      detectedFamily: detectModelFamily(fixture.model),
      delta,
      expectedTokensPresent: missingTokens.length === 0,
      missingTokens,
      staticPrefixChars: built.staticPrefix.length,
      staticPrefixHash: sha256(built.staticPrefix),
      modelInstructionsChars: delta?.length ?? 0,
      totalSectionTokens,
      withinStaticBudget: totalSectionTokens <= staticPrefixBudget(200_000),
      sharedPrefixCharsWithGeneric: 0,
    });
  }
  for (const row of rows) {
    const built = await buildSystemPrompt({
      ...FIXED_CONTEXT,
      model: row.model,
      modelInstructions: row.delta ?? undefined,
    });
    row.sharedPrefixCharsWithGeneric = commonPrefixLength(genericPrefix, built.staticPrefix);
  }
  const genericRow = rows.find((r) => r.family === "generic")!;
  const templateText = "Answer in terse single sentences.";
  const replaced =
    resolveModelInstructions({
      model: "claude-sonnet-4",
      instructionsRef: "terse",
      templates: { terse: templateText },
    }) === templateText;
  const fallback =
    resolveModelInstructions({
      model: "claude-sonnet-4",
      instructionsRef: "missing",
      templates: { terse: templateText },
    }) === builtinFamilyInstructions("claude-sonnet-4");
  return {
    families: rows,
    allFamiliesDistinct: new Set(rows.filter((r) => r.family !== "generic").map((r) => r.delta ?? "")).size === 4 && (genericRow.delta ?? "") === "",
    templateOverride: { replaced, fallback },
    maxStaticPrefixChars: Math.max(...rows.map((r) => r.staticPrefixChars)),
  };
}

export async function runCacheBreakpointEval(): Promise<CacheBreakpointEval> {
  const workspace = createTempWorkspace("codepilot-eval-cache-bp-", []);
  const provider = new ScriptedProvider([{ text: "first reply" }, { text: "second reply" }, { text: "third reply" }]);
  const model = "claude-sonnet-4-5";
  const session = await openOfflineSession({ cwd: workspace.dir, provider, model });
  try {
    await session.turns.prompt("Turn one: inspect the workspace.");
    await session.turns.prompt("Turn two: summarize what changed.");
    await session.turns.prompt("Turn three: keep the cached prefix intact.");
    const calls = provider.calls.filter((c) => !c.auxiliary);
    const metrics: CacheBreakpointCallMetrics[] = calls.map((call, index) => {
      const reconstruction = reconstructAnthropicCacheBreakpoints({
        ...(call.systemPrompt !== undefined ? { systemPrompt: call.systemPrompt } : {}),
        ...(call.systemPromptBlocks !== undefined ? { systemPromptBlocks: call.systemPromptBlocks } : {}),
        messages: call.messages,
        ...(call.tools !== undefined ? { tools: call.tools } : {}),
      });
      const systemText = call.systemPrompt ?? (call.systemPromptBlocks ?? []).join("\n\n");
      return {
        callIndex: index,
        systemPromptChars: systemText.length,
        systemBlockCount: call.systemPromptBlocks?.length ?? 1,
        systemHash: sha256(systemText),
        toolsHash: sha256(JSON.stringify(call.tools ?? [])),
        breakpointCount: reconstruction.count,
        breakpointCap: reconstruction.cap,
        systemIndexes: reconstruction.systemIndexes,
        toolIndex: reconstruction.toolIndex ?? null,
        historyBreakpointCount: reconstruction.history.length,
        runtimeNoteCount: reconstruction.runtimeNoteCount,
      };
    });
    const first = metrics[0];
    const stable = (pick: (m: CacheBreakpointCallMetrics) => string) => metrics.length > 0 && metrics.every((m) => pick(m) === pick(first!));
    const fixedLayout = metrics.every((m) => JSON.stringify(m.systemIndexes) === JSON.stringify(first!.systemIndexes) && m.toolIndex === first!.toolIndex);
    return {
      model,
      calls: metrics,
      systemPromptHashStableAcrossTurns: stable((m) => m.systemHash),
      toolsHashStableAcrossTurns: stable((m) => m.toolsHash),
      breakpointCapRespected: metrics.every((m) => m.breakpointCount <= m.breakpointCap),
      maxBreakpointCount: Math.max(0, ...metrics.map((m) => m.breakpointCount)),
      fixedBreakpointLayoutStable: fixedLayout,
    };
  } finally {
    await session.lifecycle.dispose().catch(() => undefined);
    workspace.cleanup();
  }
}

export function modelFamilyOfflineResult(prompts: ModelFamilyPromptEval, cacheBreakpoints: CacheBreakpointEval): ModelFamilyOfflineResult {
  return {
    prompts,
    cacheBreakpoints,
    pendingOnline: {
      status: "pending_user_quota_authorization",
      reason:
        "Real provider cache_read/cache_write token usage and per-family task quality require paid model API calls; this offline run made zero network/provider calls.",
      metricsRequiringRealApi: [
        "per-family task pass@k",
        "steps / promptTokens lanes (input vs cacheRead vs cacheWrite)",
        "cacheHitRate and costUSD",
        "real provider cache breakpoint hit behavior",
      ],
      command:
        "CODEPILOT_EVAL_MATRIX=1 LLM_MODELS=claude-sonnet-4,gpt-5.4,kimi-k2,gemini-2.5-pro EVAL_REPETITIONS=5 EVAL_VARIANTS=baseline corepack pnpm --filter @codepilot/evals eval:matrix",
      env: ["CODEPILOT_EVAL_MATRIX=1", "LLM_API_KEY", "LLM_PROVIDER", "LLM_BASE_URL", "LLM_MODELS", "EVAL_REPETITIONS"],
    },
  };
}

export async function runModelFamilyOfflineEval(): Promise<ModelFamilyOfflineResult> {
  const prompts = await runModelFamilyPromptEval();
  const cacheBreakpoints = await runCacheBreakpointEval();
  return modelFamilyOfflineResult(prompts, cacheBreakpoints);
}
