// One arbiter for stall/budget signals. Detectors emit signals; this table
// picks at most one notice and at most one lock for the step.

export type StallSignalKind =
  | "budget_lock"
  | "progress_lock"
  | "exploration_lock"
  | "doom_loop"
  | "consecutive_failure"
  | "plan_stall"
  | "progress_strong"
  | "exploration_strong"
  | "progress_soft"
  | "exploration_soft"
  | "budget_warning";

export interface StallSignal {
  kind: StallSignalKind;
  lock: boolean;
  notice?: string | undefined;
  wrapUp?: string | undefined;
}

const KIND_RANK: Record<StallSignalKind, number> = {
  budget_lock: 80,
  progress_lock: 70,
  exploration_lock: 60,
  doom_loop: 55,
  consecutive_failure: 50,
  plan_stall: 45,
  progress_strong: 40,
  exploration_strong: 30,
  progress_soft: 20,
  exploration_soft: 10,
  budget_warning: 5,
};

export interface StallArbitration {
  lockToolsThisTurn: boolean;
  wrapUpTrailingUser: string | undefined;
  budgetWarning: boolean;
  notices: string[];
}

/** Pick the highest-ranked signal. A lock suppresses notices. Otherwise the
 * step carries at most one notice. */
export function arbitrateStallSignals(signals: readonly StallSignal[]): StallArbitration {
  if (signals.length === 0) {
    return {
      lockToolsThisTurn: false,
      wrapUpTrailingUser: undefined,
      budgetWarning: false,
      notices: [],
    };
  }
  const ranked = [...signals].sort((a, b) => KIND_RANK[b.kind] - KIND_RANK[a.kind]);
  const winner = ranked[0]!;
  const budgetWarning = signals.some((s) => s.kind === "budget_lock" || s.kind === "budget_warning");
  if (winner.lock) {
    return {
      lockToolsThisTurn: true,
      wrapUpTrailingUser: winner.wrapUp,
      budgetWarning,
      notices: [],
    };
  }
  return {
    lockToolsThisTurn: false,
    wrapUpTrailingUser: undefined,
    budgetWarning,
    notices: winner.notice ? [winner.notice] : [],
  };
}
