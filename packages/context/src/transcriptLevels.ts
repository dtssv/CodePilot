// Named degradation levels for transcript pressure responses, shared by the
// compaction gate, overflow retry ladder, and telemetry. The levels are an
// ordered vocabulary over mechanisms CP already runs — nothing here changes
// when they fire, it only makes the firing legible.

import { FORCED_SHRINK_RUNG_RATIOS } from "./geometry.js";

/** Ordered transcript degradation levels, mildest first. Each level subsumes
 * the mechanisms of the previous ones: a summary compaction also folds, a
 * hard-trim also drops what summary would have kept. */
export const TRANSCRIPT_LEVELS = ["verbatim", "fold", "summarize", "hard-trim"] as const;

export type TranscriptLevel = (typeof TRANSCRIPT_LEVELS)[number];

export function levelRank(level: TranscriptLevel): number {
  return TRANSCRIPT_LEVELS.indexOf(level);
}

/** What a pressure response did or will do to the transcript. */
interface LevelDecision {
  /** The severest mechanism engaged at this pressure. */
  level: TranscriptLevel;
  /** Escalation depth of a forced shrink (0 = standard gear). Matches the
   * `shrinkRung` ladder in compaction geometry. */
  rung: number;
  /** Why this level applies, in the same units callers compare. */
  reason: string;
  /** Whether the trigger is proactive (local token estimate) or reactive
   * (the provider already rejected the request). Reactive pressure is always
   * at least `summarize` — the transcript as-is no longer fits, so fold alone
   * cannot be the answer. */
  trigger: "none" | "proactive-soft" | "proactive-hard" | "reactive-overflow" | "reactive-payload";
}

interface PressureInput {
  /** Local estimate of transcript tokens. */
  estimatedTokens: number;
  /** Synchronous compaction trigger (hard). */
  hardTrigger: number;
  /** Background pre-compaction trigger (soft). */
  softTrigger: number;
  /** Consecutive-failure streak driving forced-shrink depth. */
  forcedRung?: number | undefined;
  /** Overflow/payload rejection counts when a provider already rejected. */
  overflowAttempt?: number | undefined;
  payloadAttempt?: number | undefined;
}

/**
 * Pure pressure→level mapping. The thresholds come from the shared compaction
 * geometry; this function only decides which named mechanism tier they imply,
 * so the gate, the retry ladder, and diagnostics cannot drift apart.
 */
export function levelForPressure(input: PressureInput): LevelDecision {
  const rung = Math.max(0, Math.floor(input.forcedRung ?? 0));

  if ((input.overflowAttempt ?? 0) > 0) {
    return {
      level: "summarize",
      rung,
      trigger: "reactive-overflow",
      reason: `provider context-overflow rejection #${input.overflowAttempt}; transcript does not fit at verbatim level`,
    };
  }
  if ((input.payloadAttempt ?? 0) > 0) {
    return {
      level: "summarize",
      rung,
      trigger: "reactive-payload",
      reason: `provider payload rejection #${input.payloadAttempt}`,
    };
  }
  if (input.estimatedTokens >= input.hardTrigger) {
    return {
      level: "summarize",
      rung,
      trigger: "proactive-hard",
      reason: `tokens ${input.estimatedTokens} >= hard trigger ${input.hardTrigger}`,
    };
  }
  if (input.estimatedTokens >= input.softTrigger) {
    return {
      level: "fold",
      rung,
      trigger: "proactive-soft",
      reason: `tokens ${input.estimatedTokens} >= soft trigger ${input.softTrigger}`,
    };
  }
  return {
    level: "verbatim",
    rung,
    trigger: "none",
    reason: `tokens ${input.estimatedTokens} < soft trigger ${input.softTrigger}`,
  };
}

/** The level a compaction run actually reached, derived from its outcome.
 * A run whose summary failed and fell back to hard-trim is MORE degraded than
 * a clean summary run — reporting it as "summarize" would hide the loss of
 * the model-written handoff. */
export function levelOfCompactionOutcome(outcome: {
  foldedCount: number;
  summary: string;
  summaryFailure?: { outcome: "aborted" | "hard-trim-fallback" } | undefined;
  hardTrimmed?: boolean | undefined;
}): TranscriptLevel {
  if (outcome.summaryFailure?.outcome === "hard-trim-fallback" || outcome.hardTrimmed) {
    return "hard-trim";
  }
  if (outcome.summary) return "summarize";
  if (outcome.foldedCount > 0) return "fold";
  return "verbatim";
}

/** Forced-shrink target ratio for a rung, re-exported next to the vocabulary
 * so telemetry can render "rung 2 (0.3×)" without re-deriving constants. */
export function rungRatio(rung: number): number {
  const idx = Math.min(Math.max(0, Math.floor(rung)), FORCED_SHRINK_RUNG_RATIOS.length - 1);
  return FORCED_SHRINK_RUNG_RATIOS[idx]!;
}
