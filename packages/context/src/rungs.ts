// Compaction rung ladder: the explicit, ordered list of context-reduction
// mechanisms and the per-decision trace each run leaves behind.

/** Ordered context-reduction ladder, cheapest-first. `"offload"` is
 * preemptive and owned by the write path (large payloads move to the
 * artifact store before first send, recorded as `content_replacement`
 * events); the remaining three are the compact() pipeline stages. */
export const COMPACTION_RUNGS = ["offload", "prune", "summarize", "hard-trim"] as const;

export type CompactionRungKind = (typeof COMPACTION_RUNGS)[number];

/** What one rung did in one compaction run. `fired` means the mechanism was
 * invoked at all; `reason` says why it fired or was skipped (and the outcome
 * when it fired but produced nothing usable). Tokens are estimates measured
 * on the working event list before/after the stage — the freed amount is
 * derivable and therefore not duplicated here. */
export interface CompactionRungTrace {
  rung: Exclude<CompactionRungKind, "offload">;
  fired: boolean;
  reason: string;
  tokensBefore: number;
  tokensAfter: number;
}
