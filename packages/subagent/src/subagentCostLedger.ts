// Sub-agent run cost ceiling: cumulative usage → dollars → enforcement.
// Extracted from the runner factory so the enforcement rules live in one
// testable place: budget resolution, unpriced-model degraded surfacing, and
// the single abort trip when spend crosses the ceiling.

import { estimateCostUSD } from "@codepilot/context/tokens.js";

interface UsageCostSlice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUSD?: number;
}

interface CostLedger {
  /** Accumulate one usage report; trips the ceiling/degraded hooks at most
   * once each per run. */
  track(u: UsageCostSlice): void;
  readonly exceeded: boolean;
  readonly usd: number;
  readonly input: number;
  readonly output: number;
}

/** Resolve the configured dollar ceiling, or undefined when unset/disabled. */
export function subagentCostBudget(configValue: unknown): number | undefined {
  return typeof configValue === "number" && configValue > 0 ? configValue : undefined;
}

/** Tree-wide cost accumulator shared by every in-process sub-agent run of a
 * delegation tree. One mutable instance threads through the runner factory
 * options, so nested runs draw from the same pool regardless of depth. The
 * latch is one-way: once the pool is exhausted every later check trips. */
export interface TreeCostLedger {
  /** Accumulate spend attributed to one run in the tree. */
  track(usd: number): void;
  readonly exceeded: boolean;
  readonly usd: number;
  readonly budgetUsd: number;
}

export function createTreeCostLedger(budgetUsd: number): TreeCostLedger {
  let usd = 0;
  let exceeded = false;
  return {
    track(amount) {
      usd += amount;
      if (usd >= budgetUsd) exceeded = true;
    },
    get exceeded() {
      return exceeded;
    },
    get usd() {
      return usd;
    },
    get budgetUsd() {
      return budgetUsd;
    },
  };
}

export function createCostLedger(opts: {
  budgetUsd: number | undefined;
  /** Model whose price-table entry estimation falls back on. */
  model: string | undefined;
  /** Shared tree-wide accumulator; every priced usage report also feeds it,
   * and its exhaustion trips this run's ceiling exactly like a local breach. */
  tree?: TreeCostLedger;
  /** Fired once when cumulative spend crosses the ceiling — wire the run abort. */
  onExceeded: () => void;
  /** Fired once when the ceiling is configured but the model is unpriced
   * (enforcement inert) — wire operator surfacing. */
  onDegraded: () => void;
}): CostLedger {
  let usd = 0;
  let input = 0;
  let output = 0;
  let exceeded = false;
  let degraded = false;
  return {
    track(u) {
      input += u.input;
      output += u.output;
      const priced = u.costUSD ?? estimateCostUSD(opts.model, u);
      if (priced === undefined && (opts.budgetUsd !== undefined || opts.tree !== undefined) && !degraded) {
        degraded = true;
        opts.onDegraded();
      }
      usd += priced ?? 0;
      if (priced !== undefined) opts.tree?.track(priced);
      const treeTripped = opts.tree?.exceeded === true;
      if (((opts.budgetUsd !== undefined && usd >= opts.budgetUsd) || treeTripped) && !exceeded) {
        exceeded = true;
        opts.onExceeded();
      }
    },
    get exceeded() {
      return exceeded;
    },
    get usd() {
      return usd;
    },
    get input() {
      return input;
    },
    get output() {
      return output;
    },
  };
}

/** The operator-visible degraded-enforcement record: budget configured but
 * the model unpriced. Persisted in the sub-agent transcript and surfaced live
 * so a ceiling never appears to hold when it cannot. */
export function unpricedCeilingEvent(budgetUsd: number, model: string | undefined): {
  type: "error";
  message: string;
  recoverable: true;
} {
  return {
    type: "error",
    message:
      `Cost ceiling $${budgetUsd} is NOT enforced: model ${model} is unpriced ` +
      `(no provider costUSD, no price-table entry). Token spend so far is tracked but uncapped.`,
    recoverable: true,
  };
}
