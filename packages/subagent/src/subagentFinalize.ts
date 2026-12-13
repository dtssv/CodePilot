// Final handoff assembly for a subagent run: worktree snapshot annotation,
// isolation-fallback warning, cost/turn-budget signals, dropped-tool notice,
// and the authority-scan disclaimer. Annotation order is load-bearing — the
// disclaimer ends up at the very top of what the parent receives.

import { snapshotWorktreeChanges, type WorktreeHandle, type WorktreeSnapshotResult } from "@codepilot/gitops/worktree.js";
import { annotateSubagentReport } from "./outputScan.js";
import type { assessSubagentOutcome } from "./outcome.js";
import type { createCostLedger } from "./subagentCostLedger.js";

type Outcome = ReturnType<typeof assessSubagentOutcome>;
type CostLedger = ReturnType<typeof createCostLedger>;

export interface SubagentFinalizeResult {
  finalText: string;
  outcome: Outcome;
  worktreeSnapshot: WorktreeSnapshotResult | undefined;
}

/** Snapshot and annotate worktree results only after SubagentStop
 * continuations finish: those continuations can still edit files. */
export async function finalizeSubagentReport(params: {
  finalText: string;
  outcome: Outcome;
  worktreeHandle: WorktreeHandle | null;
  reusedWorktree: boolean;
  isolationFellBack: boolean;
  effectiveCwd: string;
  costLedger: CostLedger;
  costBudget: number | undefined;
  treeCostLedger?: import("./subagentCostLedger.js").TreeCostLedger;
  reachedTurnBudget: boolean;
  effectiveMaxSteps: number | undefined;
  droppedTools: string[];
  effectiveType: string;
}): Promise<SubagentFinalizeResult> {
  let {
    finalText, outcome, worktreeHandle, reusedWorktree, isolationFellBack,
    effectiveCwd, costLedger, costBudget, treeCostLedger, reachedTurnBudget, effectiveMaxSteps,
    droppedTools, effectiveType,
  } = params;
  let worktreeSnapshot: WorktreeSnapshotResult | undefined;
  if (worktreeHandle) {
    worktreeSnapshot = await snapshotWorktreeChanges(worktreeHandle, {
      message: "codepilot: snapshot subagent worktree",
    });
    if (worktreeSnapshot.error) {
      finalText +=
        `\n\n[worktree preservation warning] snapshotting failed: ${worktreeSnapshot.error}. ` +
        `The checkout was left at ${worktreeHandle.path} rather than deleting the only copy.`;
    } else if (worktreeSnapshot.changed) {
      finalText +=
        `\n\n[worktree changes — branch ${worktreeHandle.branch}` +
        (worktreeSnapshot.commitSha ? `, snapshot ${worktreeSnapshot.commitSha.slice(0, 12)}` : "") +
        `]\n` +
        `${worktreeSnapshot.diffStat || "(changes preserved)"}\n` +
        (reusedWorktree
          ? `The worktree checkout was left in place for continuation; the branch is kept for review or merge.`
          : `The worktree directory was removed; the branch is kept for review or merge.`);
    } else {
      finalText +=
        reusedWorktree
          ? `\n\n[worktree: no changes; checkout left in place for continuation]`
          : `\n\n[worktree: no changes; temporary branch removed]`;
    }
  } else if (isolationFellBack) {
    // Worktree isolation was requested but could not be provided. Keep this
    // warning after continuations too, because parallel edits are unsafe.
    finalText +=
      `\n\n⚠️ [isolation fell back to parent cwd] worktree isolation was requested but ` +
      `unavailable, so this sub-agent ran in ${effectiveCwd}. Any file edits are NOT ` +
      `isolated — if this was part of a parallel fan-out, verify no two sub-agents wrote ` +
      `the same files.`;
  }
  // Annotate after schema / worktree / SubagentStop so the parent always
  // sees the budget signal on the final handoff text.
  if (costLedger.exceeded && (costBudget !== undefined || treeCostLedger?.exceeded)) {
    finalText += treeCostLedger?.exceeded
      ? `\n\n[cost budget exceeded: the delegation tree exhausted its $${treeCostLedger.budgetUsd} subagentTreeMaxCostUSD ` +
        `ceiling (tree-wide spend $${treeCostLedger.usd.toFixed(4)}; this run spent $${costLedger.usd.toFixed(4)}) — ` +
        `the run stopped at an agent-loop checkpoint. Parent: complete the remaining work directly or raise the tree budget.]`
      : `\n\n[cost budget exceeded: spent $${costLedger.usd.toFixed(4)} of the $${costBudget} subagentMaxCostUSD ceiling — ` +
        `the run stopped at an agent-loop checkpoint. Parent: dispatch a narrower objective or raise the budget; ` +
        `resuming with continue_session_id resumes under the same ceiling.]`;
    outcome = { ...outcome, ok: false };
  }
  if (
    reachedTurnBudget &&
    typeof effectiveMaxSteps === "number" &&
    effectiveMaxSteps > 0
  ) {
    finalText +=
      `\n\n[turn budget reached: ${effectiveMaxSteps}` +
      (outcome.steps > 0 ? `, ${outcome.steps} tool step(s)` : "") +
      `. Parent: resume with continue_session_id if more work is needed; do not re-dispatch the same objective.]`;
  }
  if (droppedTools.length > 0) {
    const poolHint =
      effectiveType === "worker"
        ? "not in this agent_type pool"
        : "not in explore/plan pool (read-only; use agent_type:worker for bash/writes)";
    finalText =
      `Note: dropped tools ${poolHint}: ${droppedTools.join(", ")}.\n\n` + finalText;
  }
  // Authority scan at the handoff boundary — after every other annotation
  // so the disclaimer sits at the very top of what the parent receives.
  finalText = annotateSubagentReport(finalText);
  return { finalText, outcome, worktreeSnapshot };
}
