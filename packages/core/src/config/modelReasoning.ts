/**
 * Per-model reasoning capability catalog.
 *
 * Each entry matches a model id glob and carries the `levels` that model
 * exposes, its `default`, an optional `budgets` table, and the `wire` describing
 * *how* a level reaches the wire — plain effort field, token budget, or a
 * toggle. Data is authoritative from the GitHub catalog
 * (`catalog/model-reasoning.json`, refreshed once per calendar day); the
 * {@link BUNDLED_MODEL_REASONING} copy below is the offline seed, kept in sync
 * by `test/modelReasoning.test.ts`.
 *
 * Browser-safe: pure data + regex matching, no `node:` imports. Both the web
 * picker and the TUI resolve tiers through this module, so every client agrees.
 */

import { modelGlobMatch } from "./modelGlob.js";
import type { ReasoningEffort } from "./reasoningEffort.js";

/** How a level is delivered to a provider: verbatim field, token budget, or toggle. */
export type ReasoningWire =
  /** `reasoning_effort` / `reasoning.effort` style: send the level verbatim. */
  | { kind: "effort"; field: string; summary?: string }
  /** Anthropic / Gemini: translate the level into a thinking-token budget. */
  | {
      kind: "budget";
      field: string;
      /** Minimum budget accepted by the API (Anthropic: 1024). */
      min?: number;
      /** Tokens to reserve for the visible answer above the budget. */
      answerHeadroom?: number;
      /** Per-model budget overrides, merged in by {@link wireForEntry}. */
      budgets?: Partial<Record<ReasoningEffort, number>>;
    }
  /** Only on/off exists (e.g. kimi-k2): send a boolean flag, not a level. */
  | { kind: "toggle"; field: string };

/** One catalog row. First match wins, so specific globs come first. */
export interface ModelReasoningEntry {
  /** Anchored glob over the model id (`*` / `?`, case-insensitive). */
  match: string;
  /** Key into {@link ModelReasoningDoc.wires}. */
  wire: string;
  /** Provider-native levels. Empty = no controllable effort. */
  levels: ReasoningEffort[];
  /** Level used when the model is selected without an explicit choice. */
  default?: ReasoningEffort;
  /** Per-level token budgets for budget-wired models (Anthropic / Gemini);
   * a per-model override of the shared effort→budget table. */
  budgets?: Partial<Record<ReasoningEffort, number>>;
  description?: string;
}

export interface ModelReasoningDoc {
  version: number;
  updatedAt?: string;
  wires: Record<string, ReasoningWire>;
  models: ModelReasoningEntry[];
}

/**
 * Offline seed, shipped inside the bundle. Kept byte-equal to
 * `catalog/model-reasoning.json` (enforced by test) so a user who never gets
 * online still sees the same tiers.
 */
export const BUNDLED_MODEL_REASONING: ModelReasoningDoc = {
  version: 1,
  updatedAt: "2026-11-24",
  wires: {
    openai: { kind: "effort", field: "reasoning_effort" },
    // Responses API sends `reasoning: { effort, summary }`; `field` uses dotted
    // notation so the provider can path-set without a second flag.
    "openai-responses": {
      kind: "effort",
      field: "reasoning.effort",
      summary: "auto",
    },
    anthropic: {
      kind: "budget",
      field: "thinking.budget_tokens",
      min: 1024,
      answerHeadroom: 4096,
    },
    gemini: {
      kind: "budget",
      field: "generationConfig.thinkingConfig.thinkingBudget",
    },
    toggle: { kind: "toggle", field: "thinking" },
  },
  models: [
    { match: "gpt-5*-chat-latest", wire: "openai", levels: [], description: "Chat-latest exposes no reasoning knob" },
    { match: "gpt-5*pro*", wire: "openai", levels: ["medium", "high", "xhigh"], default: "high", description: "Pro models reason at medium or above" },
    { match: "gpt-5*codex*", wire: "openai-responses", levels: ["low", "medium", "high", "xhigh"], default: "medium" },
    { match: "gpt-5*mini", wire: "openai", levels: ["low", "medium", "high"], default: "medium" },
    { match: "gpt-5*", wire: "openai", levels: ["minimal", "low", "medium", "high", "xhigh"], default: "medium" },
    { match: "gpt-6*", wire: "openai", levels: ["low", "medium", "high", "xhigh"], default: "medium" },
    { match: "o1*", wire: "openai", levels: ["low", "medium", "high"], default: "medium" },
    { match: "o3*", wire: "openai", levels: ["low", "medium", "high"], default: "medium" },
    { match: "o4*", wire: "openai", levels: ["low", "medium", "high"], default: "medium" },
    { match: "claude-*haiku*", wire: "anthropic", levels: [] },
    {
      match: "claude-opus-4*",
      wire: "anthropic",
      levels: ["low", "medium", "high"],
      default: "medium",
      budgets: { low: 4096, medium: 12000, high: 32000 },
    },
    {
      match: "claude-sonnet-4*",
      wire: "anthropic",
      levels: ["low", "medium", "high"],
      default: "medium",
      budgets: { low: 4096, medium: 10000, high: 24000 },
    },
    {
      match: "claude-*3*7*",
      wire: "anthropic",
      levels: ["low", "medium", "high"],
      default: "medium",
      budgets: { low: 4096, medium: 10000, high: 20000 },
    },
    {
      match: "gemini-3*",
      wire: "gemini",
      levels: ["minimal", "low", "medium", "high"],
      default: "medium",
      budgets: { minimal: 128, low: 1024, medium: 8192, high: 24576 },
    },
    {
      match: "gemini-2.5*",
      wire: "gemini",
      levels: ["low", "medium", "high"],
      default: "medium",
      budgets: { low: 1024, medium: 8192, high: 24576 },
    },
    { match: "deepseek-v*", wire: "openai", levels: ["high", "max"], default: "high" },
    { match: "deepseek-reasoner", wire: "openai", levels: ["low", "medium", "high"], default: "medium" },
    { match: "glm-5*", wire: "openai", levels: ["high", "max"], default: "high" },
    { match: "glm-4*", wire: "openai", levels: ["low", "medium", "high"], default: "medium" },
    {
      match: "kimi-k2*",
      wire: "toggle",
      levels: ["high"],
      default: "high",
      description: "Kimi K2 exposes a thinking toggle, not tiered effort",
    },
    { match: "kimi-k3*", wire: "openai", levels: ["low", "medium", "high"], default: "medium" },
    { match: "minimax-m*", wire: "openai", levels: ["low", "medium", "high"], default: "medium" },
    { match: "grok-[3-9]*", wire: "openai", levels: ["low", "medium", "high"], default: "medium" },
    { match: "qwen[3-9]*", wire: "openai", levels: ["low", "medium", "high"], default: "medium" },
  ],
};

export interface ModelReasoningOverrides {
  wires?: Record<string, ReasoningWire>;
  overrides?: ModelReasoningEntry[];
}

let active: ModelReasoningDoc = BUNDLED_MODEL_REASONING;
let localOverrides: { wires: Record<string, ReasoningWire>; models: ModelReasoningEntry[] } = {
  wires: {},
  models: [],
};

/**
 * Replace the base catalog (remote sync or bundled seed). Local overrides are
 * preserved independently so a remote refresh never erases user configuration.
 * Returns false and keeps the previous document when the input is malformed.
 */
export function setModelReasoningCatalog(doc: unknown): boolean {
  const parsed = parseModelReasoningDoc(doc);
  if (!parsed) return false;
  active = parsed;
  return true;
}

/**
 * Apply local user overrides on top of the active catalog. Entries registered
 * here match before any base catalog entry. Pass undefined to clear overrides.
 */
export function setModelReasoningOverrides(config: ModelReasoningOverrides | undefined): void {
  if (!config) {
    localOverrides = { wires: {}, models: [] };
    return;
  }
  const wires: Record<string, ReasoningWire> = {};
  if (config.wires && typeof config.wires === "object") {
    for (const [key, value] of Object.entries(config.wires)) {
      const parsed = parseWire(value);
      if (parsed) wires[key] = parsed;
    }
  }
  const allWires: Record<string, ReasoningWire> = { ...active.wires, ...wires };
  const models: ModelReasoningEntry[] = [];
  if (Array.isArray(config.overrides)) {
    for (const item of config.overrides) {
      const entry = parseEntry(item, allWires);
      if (entry) models.push(entry);
    }
  }
  localOverrides = { wires, models };
}

/** Current effective catalog (local overrides prepended before the base catalog). */
export function getModelReasoningCatalog(): ModelReasoningDoc {
  if (localOverrides.models.length === 0 && Object.keys(localOverrides.wires).length === 0) {
    return active;
  }
  return {
    ...active,
    wires: { ...active.wires, ...localOverrides.wires },
    models: [...localOverrides.models, ...active.models],
  };
}

export function resetModelReasoningCatalogForTests(): void {
  active = BUNDLED_MODEL_REASONING;
  localOverrides = { wires: {}, models: [] };
}

/** First catalog row matching this model id (local overrides take precedence). */
export function lookupModelReasoning(model: string): ModelReasoningEntry | undefined {
  const m = model.trim();
  if (!m) return undefined;
  return (
    localOverrides.models.find((entry) => modelGlobMatch(entry.match, m)) ??
    active.models.find((entry) => modelGlobMatch(entry.match, m))
  );
}

/** Wire descriptor for a resolved entry (undefined when the key is unknown). */
export function wireForEntry(entry: ModelReasoningEntry | undefined): ReasoningWire | undefined {
  if (!entry) return undefined;
  const wire = localOverrides.wires[entry.wire] ?? active.wires[entry.wire];
  // Per-model budgets live on the row, so fold them into the wire passed to providers.
  if (wire?.kind === "budget" && entry.budgets) {
    return { ...wire, budgets: { ...wire.budgets, ...entry.budgets } };
  }
  return wire;
}

const KNOWN_LEVELS = new Set<string>(["minimal", "low", "medium", "high", "xhigh", "max"]);

function parseModelReasoningDoc(doc: unknown): ModelReasoningDoc | null {
  if (!doc || typeof doc !== "object") return null;
  const raw = doc as { wires?: unknown; models?: unknown; version?: unknown; updatedAt?: unknown };
  if (!Array.isArray(raw.models) || typeof raw.wires !== "object" || raw.wires === null) {
    return null;
  }
  const wires: Record<string, ReasoningWire> = {};
  for (const [key, value] of Object.entries(raw.wires as Record<string, unknown>)) {
    const wire = parseWire(value);
    if (wire) wires[key] = wire;
  }
  const models: ModelReasoningEntry[] = [];
  for (const item of raw.models) {
    const entry = parseEntry(item, wires);
    if (entry) models.push(entry);
  }
  if (models.length === 0) return null;
  return {
    version: typeof raw.version === "number" ? raw.version : 1,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined,
    wires,
    models,
  };
}

function parseWire(value: unknown): ReasoningWire | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const field = typeof v.field === "string" && v.field ? v.field : undefined;
  if (!field) return null;
  if (v.kind === "effort") {
    return typeof v.summary === "string"
      ? { kind: "effort", field, summary: v.summary }
      : { kind: "effort", field };
  }
  if (v.kind === "budget") {
    return {
      kind: "budget",
      field,
      ...(typeof v.min === "number" ? { min: v.min } : {}),
      ...(typeof v.answerHeadroom === "number" ? { answerHeadroom: v.answerHeadroom } : {}),
    };
  }
  if (v.kind === "toggle") return { kind: "toggle", field };
  return null;
}

function parseEntry(value: unknown, wires: Record<string, ReasoningWire>): ModelReasoningEntry | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.match !== "string" || !v.match) return null;
  if (typeof v.wire !== "string" || !wires[v.wire]) return null;
  if (!Array.isArray(v.levels)) return null;
  const levels = v.levels.filter((l): l is ReasoningEffort => typeof l === "string" && KNOWN_LEVELS.has(l));
  const fallback = levels[levels.length - 1];
  const preferred =
    typeof v.default === "string" && levels.includes(v.default as ReasoningEffort)
      ? (v.default as ReasoningEffort)
      : fallback;
  const budgets = parseBudgets(v.budgets);
  return {
    match: v.match,
    wire: v.wire,
    levels,
    ...(preferred ? { default: preferred } : {}),
    ...(budgets ? { budgets } : {}),
    ...(typeof v.description === "string" ? { description: v.description } : {}),
  };
}

/** Keep only known levels with positive integer budgets. */
function parseBudgets(value: unknown): Partial<Record<ReasoningEffort, number>> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const out: Partial<Record<ReasoningEffort, number>> = {};
  for (const [level, budget] of Object.entries(value as Record<string, unknown>)) {
    if (!KNOWN_LEVELS.has(level)) continue;
    if (typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0) continue;
    out[level as ReasoningEffort] = Math.floor(budget);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
