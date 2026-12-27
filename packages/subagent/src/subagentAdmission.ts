// Sub-agent run-input admission: permission-mode resolution clamped to the
// parent's ceiling, and worktree root resolution. Pure input resolution —
// no run lifecycle.

import { randomUUID } from "node:crypto";
import type { PermissionMode } from "@codepilot/contracts/modes.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { addWritableRoot, cloneSandbox } from "@codepilot/sandbox/sandbox.js";
import type { TreeCostLedger } from "./subagentCostLedger.js";
import { DEFAULT_SUBAGENT_MAX_DEPTH, delegationDepthRefusal, Semaphore } from "./subagentPrimitives.js";

export type AdmitVia = "task" | "team" | "code_mode" | "detached";

export interface AdmitSpec {
  via: AdmitVia;
  count: number;
  /** Parent nesting depth (0 at the top-level session). */
  depth: number;
  /** Team rosters run whole or not at all; fan-out may trim to the remaining cap. */
  atomic?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface SubagentLease {
  readonly id: string;
  readonly via: AdmitVia;
  readonly granted: number;
  readonly signal: AbortSignal;
  release(): void;
}

export type AdmitResult = { ok: true; lease: SubagentLease } | { ok: false; reason: string };

export interface SubagentAdmissionOptions {
  maxDepth?: number | undefined;
  maxThreads?: number | undefined;
  maxTotal?: number | undefined;
  treeCostLedger?: TreeCostLedger | undefined;
}

/** Session-wide spawn gate. Every task, team, code-mode, and detached
 * dispatch takes a lease here before a child starts. */
export class SubagentAdmission {
  readonly semaphore: Semaphore;
  private spawned = 0;
  private readonly maxDepth: number;
  private readonly maxThreads: number;
  private readonly maxTotal: number;
  private readonly treeCostLedger?: TreeCostLedger | undefined;
  private readonly leases = new Map<string, SubagentLease>();
  private readonly abort = new AbortController();

  constructor(opts: SubagentAdmissionOptions = {}) {
    this.maxDepth = opts.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH;
    this.maxThreads = opts.maxThreads ?? 6;
    this.maxTotal = opts.maxTotal ?? 200;
    this.semaphore = new Semaphore(this.maxThreads);
    this.treeCostLedger = opts.treeCostLedger;
  }

  get spawnedCount(): number {
    return this.spawned;
  }

  /** Refusal reason when the shared delegation-tree cost pool is exhausted. */
  treeCostRefusal(): string | undefined {
    const tree = this.treeCostLedger;
    if (!tree?.exceeded) return undefined;
    return (
      `Refused: the delegation tree already exhausted its $${tree.budgetUsd} ` + `subagentTreeMaxCostUSD ceiling (tree-wide spend $${tree.usd.toFixed(4)}).`
    );
  }

  /** Account direct host work (code_mode llm calls) against the shared tree
   * pool without minting a sub-agent spawn lease. */
  trackDirectCost(usd: number): void {
    if (usd > 0) this.treeCostLedger?.track(usd);
  }

  matchesLimits(maxDepth?: number, maxThreads?: number, maxTotal?: number): boolean {
    return this.maxDepth === (maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH) && this.maxThreads === (maxThreads ?? 6) && this.maxTotal === (maxTotal ?? 200);
  }

  admit(spec: AdmitSpec): AdmitResult {
    if (this.abort.signal.aborted || spec.signal?.aborted) {
      return {
        ok: false,
        reason: "Refused: the parent cancelled further sub-agent work.",
      };
    }
    const depthRefusal = delegationDepthRefusal(spec.depth, this.maxDepth, spec.via);
    if (depthRefusal) return { ok: false, reason: depthRefusal };
    const treeRefusal = this.treeCostRefusal();
    if (treeRefusal) {
      return { ok: false, reason: treeRefusal };
    }
    const want = Math.max(0, Math.floor(spec.count));
    const remaining = Math.max(0, this.maxTotal - this.spawned);
    if (want === 0) {
      return { ok: false, reason: "Refused: admit count must be at least 1." };
    }
    if (spec.atomic && want > remaining) {
      return {
        ok: false,
        reason: `Refused: this session has already spawned ${this.spawned} sub-agents; ` + `a batch of ${want} would exceed the cap of ${this.maxTotal}.`,
      };
    }
    const granted = Math.min(want, remaining);
    if (granted < 1) {
      return {
        ok: false,
        reason: `Refused: this session has already spawned ${this.spawned} sub-agents, ` + `reaching the cap of ${this.maxTotal}.`,
      };
    }
    this.spawned += granted;
    const id = `lease_${randomUUID()}`;
    const leaseAbort = new AbortController();
    const abortLease = () => {
      if (!leaseAbort.signal.aborted) leaseAbort.abort();
    };
    if (this.abort.signal.aborted || spec.signal?.aborted) abortLease();
    else {
      this.abort.signal.addEventListener("abort", abortLease, { once: true });
      spec.signal?.addEventListener("abort", abortLease, { once: true });
    }
    const lease: SubagentLease = {
      id,
      via: spec.via,
      granted,
      signal: leaseAbort.signal,
      release: () => {
        this.leases.delete(id);
        this.abort.signal.removeEventListener("abort", abortLease);
        spec.signal?.removeEventListener("abort", abortLease);
      },
    };
    this.leases.set(id, lease);
    return { ok: true, lease };
  }

  /** Parent cancellation: outstanding leases observe abort and no new admit succeeds. */
  cancelAll(): void {
    if (!this.abort.signal.aborted) this.abort.abort();
    for (const lease of this.leases.values()) {
      lease.release();
    }
    this.leases.clear();
  }
}

export function resolveSubagentPermissions(args: {
  parent?: PermissionEngine | undefined;
  customPermissionMode?: PermissionMode | undefined;
  policy?: "inherit" | "independent" | undefined;
  autoApprove?: string[] | undefined;
}): PermissionEngine {
  const { parent, customPermissionMode, policy, autoApprove } = args;
  if (customPermissionMode || !parent || policy === "independent") {
    const inherited = parent?.rules();
    return new PermissionEngine({
      permissionMode: clampModeToParent(customPermissionMode ?? "auto-edit", parent),
      autoApprove,
      ...(inherited
        ? {
            permissions: {
              allow: inherited.allow,
              ask: inherited.ask,
              deny: inherited.deny,
            },
          }
        : {}),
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
}): {
  sandbox: import("@codepilot/sandbox/sandbox.js").ResolvedSandbox;
  deliveryRoots: string[];
} {
  const { worktreePath, baseSandbox, parentDeliveryRoots } = args;
  const sandbox = cloneSandbox(baseSandbox);
  addWritableRoot(sandbox, worktreePath);
  const deliveryRoots = parentDeliveryRoots.includes(worktreePath) ? [...parentDeliveryRoots] : [worktreePath, ...parentDeliveryRoots];
  return { sandbox, deliveryRoots };
}
