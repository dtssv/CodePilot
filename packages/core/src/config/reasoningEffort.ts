/** Per-model reasoning/extended-thinking effort levels.
 *
 * Levels are an open, forward-compatible set: vendors keep adding tiers
 * (`minimal`, `xhigh`, `max`), so a hard three-value enum would silently drop
 * them. Choices resolve in this order:
 *
 * 1. explicit per-model config (`modelCapabilities.reasoningEffortChoices`),
 * 2. the remote `model-reasoning` catalog (GitHub, daily refresh) — see
 *    `modelReasoning.ts`; an entry with empty `levels` is an explicit opt-out,
 * 3. version-agnostic id heuristics (+ provider hint) as the offline fallback.
 */

import { lookupModelReasoning, wireForEntry } from "./modelReasoning.js";

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Every level, ascending. Used by budget tables and UI pickers. */
export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** UI levels: `off` clears effort; others map 1:1 to {@link ReasoningEffort}. */
export type ReasoningEffortChoice = "off" | ReasoningEffort;

/** `off` + every level. The tuple form is what `z.enum` needs. */
export const REASONING_EFFORT_CHOICES = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ReasoningEffortChoice[];

/** Levels only (no `off`), as a `z.enum`-friendly tuple. */
export const REASONING_EFFORTS_NO_OFF = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ReasoningEffort[];

const ALL_WITH_OFF: ReasoningEffortChoice[] = ["off", "low", "medium", "high"];
const OPENAI_STYLE: ReasoningEffortChoice[] = ["low", "medium", "high"];

/** Optional override from provider `modelCapabilities[model]`. */
export type ReasoningEffortCaps = {
  reasoningEffortChoices?: readonly ReasoningEffortChoice[];
};

/** Bare model name after the last `/` (gateway prefixes like `openrouter/…`). */
function bareModelId(model: string): string {
  const slash = model.lastIndexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

/** Parse `gpt-N` major version from an id (basename). Returns undefined if not gpt. */
function gptMajorVersion(id: string): number | undefined {
  const m = /\bgpt-(\d+)\b/i.exec(id);
  if (!m) return undefined;
  return Number(m[1]);
}

/** Known non-reasoning GPT families (vision/chat without controllable effort). */
function isNonReasoningGpt(id: string): boolean {
  return (
    /\bgpt-4o\b/i.test(id) ||
    /\bgpt-4\.1\b/i.test(id) ||
    /\bgpt-4-turbo\b/i.test(id) ||
    /\bgpt-3\b/i.test(id) ||
    // Plain gpt-4* that is not 4o / 4.1 / 4-turbo (already matched above).
    (/\bgpt-4\b/i.test(id) && !/\bgpt-4o\b/i.test(id) && !/\bgpt-4\.1\b/i.test(id) && !/\bgpt-4-turbo\b/i.test(id))
  );
}

/** Gemini major.minor from id, or undefined. Treats `2-5` as 2.5. */
function geminiVersion(id: string): number | undefined {
  const dotted = /gemini[_-]?(\d+)\.(\d+)/i.exec(id);
  if (dotted) return Number(dotted[1]) + Number(dotted[2]) / 10;
  const dashed = /gemini[_-]?(\d+)-(\d+)/i.exec(id);
  if (dashed) return Number(dashed[1]) + Number(dashed[2]) / 10;
  const majorOnly = /gemini[_-]?(\d+)(?:[^0-9.]|$)/i.exec(id);
  if (majorOnly) return Number(majorOnly[1]);
  return undefined;
}

/**
 * Which thinking-intensity choices make sense for this model.
 * Empty → the model does not expose a controllable effort knob in the UI.
 *
 * Precedence: explicit caps → remote catalog → id / provider heuristics.
 */
export function reasoningEffortChoicesForModel(
  model: string,
  provider?: string,
  caps?: ReasoningEffortCaps | null,
): ReasoningEffortChoice[] {
  if (caps?.reasoningEffortChoices) {
    return [...caps.reasoningEffortChoices];
  }

  const m = model.trim().toLowerCase();
  if (!m) return [];

  // Remote/bundled catalog: a matching row is authoritative, including an
  // empty `levels` (models that expose no controllable effort).
  const entry = lookupModelReasoning(m);
  if (entry) {
    if (entry.levels.length === 0) return [];
    // `off` only where it disables a thing that is otherwise on (thinking
    // budget / toggle). For a plain effort field, omitting the level already
    // means "provider default", so a second `off` would be a no-op — and the
    // id heuristics return the same shape for models with no catalog row.
    const wire = wireForEntry(entry);
    return wire && wire.kind !== "effort" ? ["off", ...entry.levels] : [...entry.levels];
  }
  const bare = bareModelId(m);
  const p = (provider ?? "").trim().toLowerCase();

  // OpenAI o-series reasoning models (o1/o3/o4 and the -codex- variants).
  if (
    /(?:^|[/_.-])o[1-9]\b/.test(m) ||
    bare.includes("o1-") ||
    bare.includes("o3-") ||
    bare.includes("o4-") ||
    bare.includes("codex-") ||
    /(^|[^a-z])o1([^a-z]|$)/.test(bare) ||
    /(^|[^a-z])o3([^a-z]|$)/.test(bare) ||
    /(^|[^a-z])o4([^a-z]|$)/.test(bare)
  ) {
    return OPENAI_STYLE;
  }

  // GPT: major ≥ 5 has effort; 4o / 4.1 / 4-turbo / 3.x / plain 4 do not.
  const gptMaj = gptMajorVersion(bare) ?? gptMajorVersion(m);
  if (gptMaj !== undefined) {
    if (isNonReasoningGpt(bare) || isNonReasoningGpt(m)) return [];
    if (gptMaj >= 5) return OPENAI_STYLE;
    return [];
  }

  // DeepSeek reasoner / R1 family.
  if (
    bare.includes("deepseek-r") ||
    m.includes("deepseek-r") ||
    bare.includes("reasoner") ||
    m.includes("reasoner") ||
    /(?:^|[^a-z])r1(?:[^a-z]|$)/.test(bare)
  ) {
    return OPENAI_STYLE;
  }

  // Reasoning-first families served through OpenAI-compatible gateways. These
  // take an `reasoning_effort` passthrough (the aggregator normalises it); the
  // match stays version-agnostic so new releases need no table edit. A model
  // that does NOT accept the knob must opt out via
  // `modelCapabilities.reasoningEffortChoices` (e.g. `[]`).
  if (
    /\bdeepseek[-_]v/i.test(bare) || // deepseek-v4.1-flash
    /\bglm[-_]?\d/i.test(bare) || // glm-5.3, glm-4.6
    /\bkimi[-_]?k/i.test(bare) || // kimi-k2.6 / kimi-k3
    /\bminimax[-_]?m/i.test(bare) || // minimax-m3
    /\bmimo[-_]?v/i.test(bare) || // mimo-v2.6
    /\bnemotron/i.test(bare) || // nemotron-3-ultra
    /\bqwen[-_]?[3-9]/i.test(bare) || // qwen3.8-flash-next
    /\bgrok[-_]?[3-9]/i.test(bare) // grok-4
  ) {
    return OPENAI_STYLE;
  }

  // Gemini: thinking marker or version ≥ 2.5.
  if (bare.includes("gemini") || m.includes("gemini")) {
    if (bare.includes("thinking") || m.includes("thinking")) return ALL_WITH_OFF;
    const ver = geminiVersion(bare) ?? geminiVersion(m);
    if (ver !== undefined && ver >= 2.5) return ALL_WITH_OFF;
    return [];
  }

  // Anthropic Claude with extended thinking (Sonnet/Opus 3.7+, 4.x).
  const isClaude = p === "anthropic" || bare.includes("claude") || m.includes("claude");
  if (isClaude) {
    if ((bare.includes("haiku") || m.includes("haiku")) && !m.includes("thinking")) {
      return [];
    }
    if (
      bare.includes("opus") ||
      bare.includes("sonnet") ||
      m.includes("opus") ||
      m.includes("sonnet") ||
      m.includes("3-7") ||
      m.includes("3.7") ||
      /(?:^|[^a-z])4(?:[-.]|$)/.test(bare) ||
      m.includes("thinking")
    ) {
      return ALL_WITH_OFF;
    }
  }

  // Explicit "thinking" / "reason" in the id (gateway aliases, GLM-zero, …).
  if (m.includes("thinking") || /\breason(?:ing|er)?\b/.test(bare) || m.includes("reasoner")) {
    return ALL_WITH_OFF;
  }

  return [];
}

export function supportsReasoningEffort(
  model: string,
  provider?: string,
  caps?: ReasoningEffortCaps | null,
): boolean {
  return reasoningEffortChoicesForModel(model, provider, caps).length > 0;
}

/** Map a UI choice onto the config value (`undefined` = thinking off). */
export function reasoningEffortFromChoice(
  choice: ReasoningEffortChoice | null | undefined,
): ReasoningEffort | undefined {
  if (!choice || choice === "off") return undefined;
  return choice;
}

export function reasoningEffortToChoice(
  effort: ReasoningEffort | undefined | null,
): ReasoningEffortChoice {
  if (!effort) return "off";
  return effort;
}
