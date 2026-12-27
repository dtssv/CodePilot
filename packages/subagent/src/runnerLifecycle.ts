// Lifecycle helpers for a sub-agent run: hook notifications around run start
// and best-effort preservation/removal of an isolated worktree on exit.

import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { CustomAgent } from "@codepilot/skills/customAgents.js";
import { removeWorktree, snapshotWorktreeChanges, type WorktreeHandle, type WorktreeSnapshotResult } from "@codepilot/platform/worktree.js";
import type { SubagentIsolationResult } from "./subagentIsolation.js";
import type { SubagentRunSpec } from "./subagentPrimitives.js";

interface SubagentHookContext {
  custom: CustomAgent | undefined;
  isResume: boolean;
  subagentOwnerId: string;
  iso: SubagentIsolationResult;
}

export async function notifySubagentHooks(hooks: HookEngine | undefined, prep: SubagentHookContext, spec: SubagentRunSpec): Promise<void> {
  const { objective, cwd, agentType, depth, isolation } = spec;
  const { custom, isResume, subagentOwnerId, iso } = prep;
  const { effectiveCwd, worktreeHandle } = iso;
  const hookAgentType = custom?.name ?? agentType ?? "explore";
  if (hooks?.hasHooks("SubagentStart")) {
    await hooks
      .runSubagentStart(hookAgentType, {
        objective,
        cwd: effectiveCwd,
        parent_cwd: cwd,
        depth: depth ?? 1,
        isolation: isolation ?? "none",
        session_id: subagentOwnerId,
        resumed: isResume,
      })
      .catch(() => undefined);
  }
  if (effectiveCwd !== cwd && hooks?.hasHooks("CwdChanged")) {
    await hooks
      .runCwdChanged({
        previous: cwd,
        next: effectiveCwd,
        reason: worktreeHandle ? "worktree" : "shared_worktree",
      })
      .catch(() => undefined);
  }
}

export async function cleanupSubagentWorktree(
  hooks: HookEngine | undefined,
  worktreeHandle: WorktreeHandle | null,
  reusedWorktree: boolean,
  initialSnapshot: WorktreeSnapshotResult | undefined,
): Promise<void> {
  let worktreeSnapshot = initialSnapshot;
  // Never delete unsnapshotted work. The normal path snapshots after
  // SubagentStop; exceptional exits snapshot here before cleanup. When
  // preservation fails, leave the checkout in place instead of destroying
  // the only copy.
  if (worktreeHandle && !reusedWorktree) {
    worktreeSnapshot ??= await snapshotWorktreeChanges(worktreeHandle, {
      message: "codepilot: snapshot subagent worktree",
    }).catch((err) => ({
      changed: true,
      snapshotCreated: false,
      diffStat: "",
      error: (err as Error).message ?? String(err),
    }));
    if (!worktreeSnapshot.error) {
      const removed = await removeWorktree(worktreeHandle, {
        keepBranch: worktreeSnapshot.changed,
      })
        .then(() => true)
        .catch(() => false);
      // WorktreeRemove observational hook — the symmetric lifecycle
      // counterpart of the WorktreeCreate fire at isolation setup.
      // Post-act only: removal is cleanup, nothing here can gate.
      if (removed && hooks?.hasHooks("WorktreeRemove")) {
        await hooks
          .runWorktreeRemove({
            path: worktreeHandle.path,
            branch: worktreeHandle.branch,
            keepBranch: worktreeSnapshot.changed,
          })
          .catch(() => undefined);
      }
    }
  }
}
