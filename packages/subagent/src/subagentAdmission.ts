// Sub-agent run-input admission: permission-mode resolution clamped to the
// parent's ceiling, and worktree root resolution. Pure input resolution —
// no run lifecycle.

import type { PermissionMode } from "@codepilot/contracts/modes.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { addWritableRoot, cloneSandbox } from "@codepilot/sandbox/sandbox.js";

export function resolveSubagentPermissions(args: {
  parent?: PermissionEngine;
  customPermissionMode?: import("@codepilot/contracts/modes.js").PermissionMode;
  policy?: "inherit" | "independent";
  autoApprove?: string[];
}): PermissionEngine {
  const { parent, customPermissionMode, policy, autoApprove } = args;
  if (customPermissionMode || !parent || policy === "independent") {
    return new PermissionEngine({
      permissionMode: clampModeToParent(customPermissionMode ?? "auto-edit", parent),
      autoApprove,
    });
  }
  return parent;
}

// How much each mode runs unattended. A fresh sub-agent engine is clamped to
// the parent's rank so declaring independence never widens what may run
// without asking: "dont-ask" auto-denies (never prompts), "ask" prompts,
// "auto-edit" auto-approves edits, "auto" lets a classifier approve more,
// "yolo" approves everything.
const MODE_RANK: Record<import("@codepilot/contracts/modes.js").PermissionMode, number> = {
  "dont-ask": 0,
  ask: 1,
  "auto-edit": 2,
  auto: 3,
  yolo: 4,
};

function clampModeToParent(
  mode: import("@codepilot/contracts/modes.js").PermissionMode,
  parent?: PermissionEngine,
): import("@codepilot/contracts/modes.js").PermissionMode {
  if (!parent) return mode;
  const parentMode = parent.getMode();
  return MODE_RANK[mode] <= MODE_RANK[parentMode] ? mode : parentMode;
}

/**
 * Re-anchor a worktree sub-agent's sandbox and delivery roots to the worktree
 * path (it lives outside the parent cwd). The sandbox is CLONED so the parent's
 * policy is never widened; the worktree is prepended to delivery roots.
 */
export function resolveWorktreeRoots(args: {
  worktreePath: string;
  baseSandbox: import("@codepilot/sandbox/sandbox.js").ResolvedSandbox;
  parentDeliveryRoots: readonly string[];
}): { sandbox: import("@codepilot/sandbox/sandbox.js").ResolvedSandbox; deliveryRoots: string[] } {
  const { worktreePath, baseSandbox, parentDeliveryRoots } = args;
  const sandbox = cloneSandbox(baseSandbox);
  addWritableRoot(sandbox, worktreePath);
  const deliveryRoots = parentDeliveryRoots.includes(worktreePath)
    ? [...parentDeliveryRoots]
    : [worktreePath, ...parentDeliveryRoots];
  return { sandbox, deliveryRoots };
}
