// Sub-agent filesystem isolation setup: worktree creation/reattach, shared
// team worktrees, sandbox/delivery-root re-anchoring, and the fallback note
// when git is unavailable. Compute-and-return — no run-loop state.

import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import { createWorktree, attachWorktree, type WorktreeHandle } from "@codepilot/platform/worktree.js";
import { resolveWorktreeRoots } from "./subagentAdmission.js";
import type { SubagentStore } from "./subagentStore.js";
import type { Isolation } from "./subagentPrimitives.js";

export interface SubagentIsolationResult {
  worktreeHandle: WorktreeHandle | null;
  effectiveCwd: string;
  isolationNote: string;
  isolationFellBack: boolean;
  worktreeSandbox: ResolvedSandbox | undefined;
  worktreeDeliveryRoots: string[] | undefined;
  reusedWorktree: boolean;
}

/** Set up the sub-agent's filesystem isolation. `resolveBaseSandbox` and
 * `parentDeliveryRoots` are thunks because the parent's live views can move;
 * each re-anchor reads them at use time exactly as inline setup did. */
export async function setupSubagentIsolation(params: {
  isolation: Isolation | undefined;
  sharedWorktreePath: string | undefined;
  isResume: boolean;
  store: SubagentStore | null;
  ownerId: string;
  cwd: string;
  label: string;
  hooks: HookEngine | undefined;
  resolveBaseSandbox: () => ResolvedSandbox;
  parentDeliveryRoots: () => string[];
}): Promise<SubagentIsolationResult> {
  const { isolation, sharedWorktreePath, isResume, store, ownerId, cwd, label, hooks } = params;
  let worktreeHandle: WorktreeHandle | null = null;
  let effectiveCwd = cwd;
  let isolationNote = "";
  let isolationFellBack = false;
  let worktreeSandbox: ResolvedSandbox | undefined;
  let worktreeDeliveryRoots: string[] | undefined;
  let reusedWorktree = false;
  if (isolation === "worktree") {
    // On a continue, try to re-attach to the sub-agent's prior worktree so it
    // resumes on its own branch (with earlier commits) rather than branching
    // from a fresh HEAD. Falls through to a fresh worktree if unavailable.
    let reattached = false;
    if (isResume && store) {
      const meta = await store.loadMeta(ownerId);
      if (meta.worktree) {
        const att = await attachWorktree(meta.worktree);
        if (att.ok) {
          worktreeHandle = att.worktree;
          effectiveCwd = att.worktree.path;
          reusedWorktree = att.reused;
          reattached = true;
          const reanchored = resolveWorktreeRoots({
            worktreePath: effectiveCwd,
            baseSandbox: params.resolveBaseSandbox(),
            parentDeliveryRoots: params.parentDeliveryRoots(),
          });
          worktreeSandbox = reanchored.sandbox;
          worktreeDeliveryRoots = reanchored.deliveryRoots;
          isolationNote =
            `\n\n[worktree isolation] You are continuing in your prior git worktree.\n` +
            `  path: ${att.worktree.path}\n  branch: ${att.worktree.branch}\n` +
            `  base: ${att.worktree.baseRef}\n` +
            `Your earlier changes on this branch are present. Edits land in this isolated ` +
            `checkout and do NOT affect the parent's working tree. Before cleanup the harness ` +
            `snapshots remaining uncommitted work onto this branch; do not commit solely to preserve it.`;
        }
      }
    }
    if (!reattached) {
      const wt = await createWorktree({
        cwd,
        label,
      });
      if (wt.ok) {
        worktreeHandle = wt.worktree;
        effectiveCwd = wt.worktree.path;
        if (hooks?.hasHooks("WorktreeCreate")) {
          await hooks
            .runWorktreeCreate({
              path: wt.worktree.path,
              branch: wt.worktree.branch,
              baseRef: wt.worktree.baseRef,
              repoRoot: wt.worktree.repoRoot,
              label,
            })
            .catch(() => undefined);
        }
        const reanchored = resolveWorktreeRoots({
          worktreePath: effectiveCwd,
          baseSandbox: params.resolveBaseSandbox(),
          parentDeliveryRoots: params.parentDeliveryRoots(),
        });
        worktreeSandbox = reanchored.sandbox;
        worktreeDeliveryRoots = reanchored.deliveryRoots;
        isolationNote =
          `\n\n[worktree isolation] You are running in a linked git worktree.\n` +
          `  path: ${wt.worktree.path}\n  branch: ${wt.worktree.branch}\n` +
          `  base: ${wt.worktree.baseRef}\n` +
          `Your edits land in this isolated checkout and do NOT affect the parent's working tree. ` +
          `The worktree is removed automatically when you finish; before removal the harness snapshots ` +
          `remaining uncommitted work onto the branch for the parent to review or merge. Do not commit solely to preserve your work.`;
      } else {
        // Fall back to the parent cwd. Surface the reason prominently — a parallel
        // fan-out that silently got no isolation can have two workers writing the
        // SAME files in the parent tree.
        isolationFellBack = true;
        isolationNote =
          `\n\n⚠️ [worktree isolation UNAVAILABLE] requested isolation could not be set up ` +
          `(${wt.reason} — ${wt.message}). You are running directly in the parent's working ` +
          `tree (${cwd}). If other sub-agents are running in parallel, DO NOT assume your ` +
          `file writes are isolated — coordinate or avoid editing the same files, and report ` +
          `exactly which files you changed in your conclusion.`;
      }
    }
    // Record the worktree so a later continue can re-attach to it.
    if (worktreeHandle && store) {
      await store.saveMeta(ownerId, {
        worktree: {
          path: worktreeHandle.path,
          branch: worktreeHandle.branch,
          baseRef: worktreeHandle.baseRef,
          ...(worktreeHandle.baseSha ? { baseSha: worktreeHandle.baseSha } : {}),
          repoRoot: worktreeHandle.repoRoot,
        },
      });
    }
  }

  // A shared worktree supplied by the caller (team `shared_worktree`): run
  // inside it, re-anchoring sandbox/delivery roots (same as the
  // `isolation: "worktree"` path). Skipped when the isolation path already
  // created a worktree.
  if (!worktreeHandle && sharedWorktreePath && sharedWorktreePath.trim().length > 0) {
    effectiveCwd = sharedWorktreePath;
    const reanchored = resolveWorktreeRoots({
      worktreePath: effectiveCwd,
      baseSandbox: params.resolveBaseSandbox(),
      parentDeliveryRoots: params.parentDeliveryRoots(),
    });
    worktreeSandbox = reanchored.sandbox;
    worktreeDeliveryRoots = reanchored.deliveryRoots;
    isolationNote =
      `\n\n[shared team worktree] You are running in a git worktree shared with other team members.\n` +
      `  path: ${sharedWorktreePath}\n` +
      `Edits here do NOT affect the parent's working tree, but they are visible to teammates; avoid overwriting files outside your assignment. ` +
      `When the team finishes, the harness snapshots remaining uncommitted work onto the team branch before removing the checkout.`;
  }

  return {
    worktreeHandle,
    effectiveCwd,
    isolationNote,
    isolationFellBack,
    worktreeSandbox,
    worktreeDeliveryRoots,
    reusedWorktree,
  };
}
