// Layered system prompt builder (parent agent).
//
// Three tiers (cache-friendly):
//   1. staticPrefix  — identity + policy sections (byte-stable for a given tool-set)
//   2. stableContext — lean env / git identity / thin memory index / skills
//   3. volatileSuffix — session_id / scratch_dir / today / mode / permission / delivery_roots / plan /
//                       session notes (sandbox, resume, …)
//
// Static sections come from fixed blocks + profiles (see blocks.ts / profiles.ts).
// Sub-agents use a dedicated specialist path — see subagentPrompt.ts.

import type { AgentMode } from "@codepilot/contracts/modes.js";
import { defaultEnvironmentProvider } from "@codepilot/platform/env.js";
import { assembleSectionsDetailed, type SectionTokenReport } from "./assemble.js";
import { materializeBlocks } from "./blocks.js";
import { buildHarnessSuffix, buildVolatileSections, renderPlanBlock } from "./harness.js";
import { resolveModelInstructions } from "./modelFamily.js";
import { blocksForContext } from "./profiles.js";
import { buildSubagentSystemPrompt } from "./subagentPrompt.js";
import type { OutputStyle, SystemPromptComposition, SystemPromptContext, SystemPromptResult } from "./types.js";

/**
 * Soft budget for the assembled static system prefix (excludes stableContext).
 * Soft warn above this; hard warn above 2×. Tests assert over-budget via
 * {@link assertStaticPrefixBudget}.
 */
export const STATIC_PREFIX_TARGET_TOKENS = 3500;

/** Static-prefix budget scaled to the model window: `min(3500, window*0.15)` —
 * a 4k-context model cannot afford the same prefix as a 200k one. Falls back
 * to the global constant when the window is unknown. */
export function staticPrefixBudget(contextWindow?: number): number {
  if (contextWindow && Number.isFinite(contextWindow) && contextWindow > 0) {
    return Math.min(STATIC_PREFIX_TARGET_TOKENS, Math.floor(contextWindow * 0.15));
  }
  return STATIC_PREFIX_TARGET_TOKENS;
}

export { renderPlanBlock };

export async function buildSystemPrompt(ctx: SystemPromptContext): Promise<SystemPromptResult> {
  // Specialist short templates — do not assemble the parent block profile.
  if (ctx.subagent) {
    return buildSubagentSystemPrompt(ctx);
  }

  const envProvider = ctx.environmentProvider ?? defaultEnvironmentProvider;
  const envSnapshot = await envProvider.snapshot(ctx.cwd);
  const assembled = await buildStaticPrefixDetailed({
    ...ctx,
    gitInRepo: envSnapshot.git?.inRepo === true,
  });
  warnStaticPrefixBudget(assembled.sections, assembled.totalTokens, ctx.contextWindow);
  const harness = await buildHarnessSuffix(ctx, {
    mode: "parent",
    modeGuidance: modeGuidance(ctx.mode ?? "agent", ctx.toolNames),
    outputStyleGuidance: outputStyleGuidance(ctx.outputStyle ?? "concise") + languageDirective(ctx.language),
    envSnapshot,
  });
  const composition: SystemPromptComposition = {
    static: assembled.sections.map((s) => ({
      name: s.name,
      text: s.text,
      tokens: s.tokens,
    })),
    stable: harness.stableSections,
    volatile: harness.volatileSections,
  };
  return assembleResult(assembled.text, harness.stable, harness.volatile, assembled.sections, composition);
}

/**
 * Refresh only the volatile tail, reusing a cached prefix. Callers use this
 * when permission / sandbox / delivery / plan / output-style change — anything
 * that must NOT rewrite staticPrefix or stableContext (and must not
 * re-snapshot git/memory into the cached system block).
 */
export async function refreshVolatileSystemPrompt(
  previous: Pick<SystemPromptResult, "staticPrefix" | "stableContext" | "composition">,
  ctx: SystemPromptContext,
): Promise<SystemPromptResult> {
  const volatileSections = await buildVolatileSections(ctx, {
    mode: ctx.subagent ? "subagent" : "parent",
    modeGuidance: modeGuidance(ctx.mode ?? "agent", ctx.toolNames),
    outputStyleGuidance: outputStyleGuidance(ctx.outputStyle ?? "concise") + languageDirective(ctx.language),
  });
  const volatile = volatileSections.map((s) => s.text).join("\n\n");
  if (previous.composition && previous.composition.volatile.map((s) => s.text).join("\n\n") === volatile) {
    return assembleResult(previous.staticPrefix, previous.stableContext, volatile, undefined, previous.composition);
  }
  const composition: SystemPromptComposition | undefined = previous.composition
    ? {
        static: previous.composition.static,
        stable: previous.composition.stable,
        volatile: volatileSections.map((s, index) => ({
          name: /^<([a-z_]+)>/.exec(s.text)?.[1] ?? (s.text.startsWith("## Collaboration Modes") ? "collaboration-modes" : `volatile-${index}`),
          text: s.text,
          reason: s.reason,
        })),
      }
    : undefined;
  return assembleResult(previous.staticPrefix, previous.stableContext, volatile, undefined, composition);
}

/** Compose the full system prompt from its three cache tiers. Exported so
 * session persistence can re-render `full` when the frozen volatile tail is
 * reconstructed from the JSONL injection log without re-running assembly. */
export function composeSystemPromptFull(staticPrefix: string, stable: string, volatile: string): string {
  return `${staticPrefix + (staticPrefix.endsWith("\n") ? "" : "\n")}\n${stable}${volatile ? `\n\n${volatile}` : ""}`;
}

function assembleResult(
  staticPrefix: string,
  stable: string,
  volatile: string,
  sections?: SectionTokenReport[],
  composition?: SystemPromptComposition,
): SystemPromptResult {
  const full = composeSystemPromptFull(staticPrefix, stable, volatile);
  return {
    staticPrefix,
    stableContext: stable,
    volatileSuffix: volatile,
    dynamicSuffix: stable,
    full,
    sections: sections?.map((s) => ({
      name: s.name,
      text: s.text,
      tokens: s.tokens,
    })),
    ...(composition ? { composition } : {}),
  };
}

async function buildStaticPrefixDetailed(ctx: SystemPromptContext) {
  const have = new Set(ctx.toolNames);
  const parts = materializeBlocks(blocksForContext(ctx), ctx);
  const modelInstructions = (
    ctx.modelInstructions ??
    resolveModelInstructions({
      ...(ctx.model !== undefined ? { model: ctx.model } : {}),
    })
  )?.trim();
  if (modelInstructions) {
    parts.push({
      name: "model-instructions",
      // After every core block: the refinement layer reads last in the cached
      // static tier, so model-specific guidance always has the final word
      // without rewriting the policy it refines.
      order: 10_000,
      source: "model",
      text: modelInstructions,
    });
  }
  if (ctx.additionalSections) {
    for (const s of ctx.additionalSections) parts.push({ ...s });
  }
  // Adjudication reaches only sections that will actually render: rewriting
  // a section the requires-filter would drop anyway is pure process-spawn
  // cost with no effect on the prompt.
  if (ctx.sectionAdjudicator) {
    const renderable = parts.filter((s) => !s.requires || s.requires.every((t) => have.has(t)));
    const adjudicated: typeof parts = [];
    for (const s of renderable) {
      const r = await ctx.sectionAdjudicator({
        section: s.name,
        order: s.order,
        text: s.text,
        toolNames: ctx.toolNames,
        cwd: ctx.cwd,
      });
      if (r === undefined) {
        adjudicated.push(s);
      } else if (r.text !== null && r.text.length > 0) {
        adjudicated.push({ ...s, text: r.text });
      }
      // null or empty text drops the section — the deletion half of the
      // adjudication contract.
    }
    return assembleSectionsDetailed(adjudicated, have);
  }
  return assembleSectionsDetailed(parts, have);
}

/** Soft/hard warn when the static prefix exceeds {@link STATIC_PREFIX_TARGET_TOKENS}. */
export function warnStaticPrefixBudget(sections: SectionTokenReport[], totalTokens: number, contextWindow?: number): void {
  const budget = staticPrefixBudget(contextWindow);
  if (totalTokens <= budget) return;
  const top = [...sections]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 5)
    .map((s) => `${s.name}=${s.tokens}`)
    .join(", ");
  const level = totalTokens > budget * 2 ? "hard" : "soft";
  console.warn(`[systemPrompt] static prefix ${level} budget: ${totalTokens} tokens ` + `(target ${budget}). top: ${top}`);
}

/**
 * Test helper: throw when the assembled static prefix exceeds the soft budget.
 * Production uses {@link warnStaticPrefixBudget} (warn-only).
 */
export function assertStaticPrefixBudget(totalTokens: number, contextWindow?: number): void {
  const budget = staticPrefixBudget(contextWindow);
  if (totalTokens > budget) {
    throw new Error(`static prefix over budget: ${totalTokens} > ${budget}`);
  }
}

function modeGuidance(mode: AgentMode, _toolNames: string[]): string {
  switch (mode) {
    case "chat":
      return [
        "**Mode: `chat` (read-only Q&A).**",
        "- No mutating tools. Do not change the codebase or pretend to; describe the diff instead if asked to edit.",
        "- Short prose answers; clarify only if needed (≤4 questions).",
      ].join("\n");
    case "plan":
      return [
        "**Mode: `plan` (read-only exploration + planning).**",
        "- Read-only tools plus `plan` / `memory_write` (explicit remember only). No `bash` / writes / `task`.",
        '- Surface unknowns; when ready call `plan` with `action: "done"` and a one-paragraph summary.',
      ].join("\n");
    default:
      return ["**Mode: `agent`.** Normal tools are available. Use them as needed; make the smallest verifiable change."].join("\n");
  }
}

function languageDirective(language: string | undefined): string {
  const lang = (language ?? "").trim();
  if (!lang) return "";
  return `\n\nOutput language: the user has configured "${lang}" as the output language. Write ALL responses, plans, and summaries in ${lang}. Code, identifiers, and code comments stay in English.`;
}

function outputStyleGuidance(style: OutputStyle): string {
  switch (style) {
    case "explanatory":
      return ["### Output Style: `explanatory`", "- Lead with **why** then **what**; one-sentence trade-offs for non-obvious choices. No fluff."].join("\n");
    case "learning":
      return [
        "### Output Style: `learning`",
        "- Teach as you go (name the concept + one line); cite `file:line`. Do not over-explain what the user already knows.",
      ].join("\n");
    default:
      return ["### Output Style: `concise` (default)", "- One word when one word suffices. Do not teach unless asked."].join("\n");
  }
}
