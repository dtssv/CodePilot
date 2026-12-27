// Per-model reasoning catalog vocabulary: wire shapes, catalog rows, document
// and override shapes. Pure types — leaf module; the resolution logic and the
// bundled catalog live in config/modelReasoning.ts, which re-exports these.

import type { ReasoningEffort } from "./reasoningEffort.js";

/** How a level is delivered to a provider: verbatim field, token budget, or toggle. */
export type ReasoningWire =
  /** `reasoning_effort` / `reasoning.effort` style: send the level verbatim. */
  | { kind: "effort"; field: string; summary?: string | undefined }
  /** Anthropic / Gemini: translate the level into a thinking-token budget. */
  | {
      kind: "budget";
      field: string;
      /** Minimum budget accepted by the API (Anthropic: 1024). */
      min?: number | undefined;
      /** Tokens to reserve for the visible answer above the budget. */
      answerHeadroom?: number | undefined;
      /** Per-model budget overrides, merged in by {@link wireForEntry}. */
      budgets?: Partial<Record<ReasoningEffort, number>> | undefined;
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
  default?: ReasoningEffort | undefined;
  /** Per-level token budgets for budget-wired models (Anthropic / Gemini);
   * a per-model override of the shared effort→budget table. */
  budgets?: Partial<Record<ReasoningEffort, number>> | undefined;
  description?: string | undefined;
}

export interface ModelReasoningDoc {
  version: number;
  updatedAt?: string | undefined;
  wires: Record<string, ReasoningWire>;
  models: ModelReasoningEntry[];
}

export interface ModelReasoningOverrides {
  wires?: Record<string, ReasoningWire> | undefined;
  overrides?: ModelReasoningEntry[] | undefined;
}
