// Team workspace setup: isolation-mode topology (per-member / shared / none),
// worktree creation, and degradation notes. Compute-and-return — no member
// fan-out or merge state.

import { createWorktree, resolveRepoRoot, type WorktreeHandle } from "@codepilot/gitops/worktree.js";

import type { TeamMessageEvent } from "@codepilot/contracts/events.js";
import type { TeamSpec } from "./teamSpec.js";

export interface TeamWorkspace {
  isolation: "per-member" | "shared" | "none";
  /** shared mode: the one shared checkout. */
  worktree: WorktreeHandle | null;
  memberCwd: string;
  /** per-member mode: doer index → that member's private worktree. */
  memberWorktrees: Map<number, WorktreeHandle>;
}

/** Create the team's workspace topology. `notes` is appended in place — the
 * degradation reasons surface in the final merge output in spec order. */
export async function setupTeamWorkspace(params: {
  spec: TeamSpec;
  cwd: string;
  names: string[];
  notes: string[];
  emit: (msg: Omit<TeamMessageEvent, "type" | "timestamp">) => Promise<void>;
}): Promise<TeamWorkspace> {
  const { spec, cwd, names, notes, emit } = params;
 // --- workspace setup by isolation mode -------------------------------
  // Default (neither field set) is per-member isolation:
  // concurrent member writes can never physically overwrite each other, and
  // the merge is a structured step. Legacy `shared_worktree` maps onto the
  // explicit modes.
  const isolation: "per-member" | "shared" | "none" =
    spec.isolation ??
    (spec.shared_worktree === true ? "shared" : spec.shared_worktree === false ? "none" : "per-member");

  let worktree: WorktreeHandle | null = null; // shared mode: the one shared checkout
  let memberCwd = cwd;
  /** per-member mode: doer index → that member's private worktree. */
  const memberWorktrees = new Map<number, WorktreeHandle>();

  if (isolation === "shared") {
    const wt = await createWorktree({ cwd: cwd, label: "team" });
    if (wt.ok) {
      worktree = wt.worktree;
      memberCwd = wt.worktree.path;
      await emit({
        from: "team",
        to: "all",
        kind: "status",
        content:
          `shared worktree ready: ${wt.worktree.path} (branch ${wt.worktree.branch}, ` +
          `base ${wt.worktree.baseRef})`,
      });
    } else {
      notes.push(
        `shared worktree unavailable (${wt.reason}: ${wt.message}); members ran in the parent cwd`,
      );
    }
  } else if (isolation === "per-member") {
    // One worktree per editing member, all forked from the same base commit —
    // created up-front so no member starts before its isolation exists. The
    // leader is read-only and stays in the parent cwd: it sees exactly the
    // baseline the members branched from. When the cwd is not a git repo at
    // all, skip the per-member creation storm: one concise degradation note.
    const repoRoot = await resolveRepoRoot(cwd);
    if (repoRoot === null) {
      notes.push(
        "per-member isolation unavailable (not a git repo); members ran in the parent cwd — " +
          "concurrent same-file writes could overwrite each other",
      );
    } else {
      const doerIndexes = spec.members
        .map((m, i) => ({ m, i }))
        .filter((x) => x.m.role !== "leader")
        .map((x) => x.i);
      const created = await Promise.all(
        doerIndexes.map(async (i) => ({ i, wt: await createWorktree({ cwd: cwd, label: `team-m${i}` }) })),
      );
      let failures = 0;
      for (const { i, wt } of created) {
        if (wt.ok) {
          memberWorktrees.set(i, wt.worktree);
        } else {
          failures++;
          notes.push(
            `member ${names[i]} worktree unavailable (${wt.reason}: ${wt.message}); ` +
              `that member ran in the parent cwd WITHOUT isolation`,
          );
        }
      }
      if (memberWorktrees.size > 0) {
        await emit({
          from: "team",
          to: "all",
          kind: "status",
          content:
            `per-member isolation: ${memberWorktrees.size} private worktree(s) ready ` +
            `(base ${[...memberWorktrees.values()][0]!.baseRef}); ` +
            `member writes cannot overwrite each other — conflicts merge structurally`,
        });
      }
      if (failures > 0 && memberWorktrees.size === 0) {
        notes.push(
          "per-member isolation unavailable entirely; ALL members ran in the parent cwd — " +
            "concurrent same-file writes could overwrite each other",
        );
      }
    }
  } else {
    notes.push(
      'isolation explicitly disabled (isolation: "none"); members edited the parent checkout directly',
    );
  }
  return { isolation, worktree, memberCwd, memberWorktrees };
}
