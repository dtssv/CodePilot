// Git worktree isolation for sub-agents.
//
// Creates a linked git worktree for `isolation: "worktree"` sub-agents, so
// parallel fan-outs can each mutate files without stomping each other or the
// parent tree. Shares the .git object database; edits land in the worktree's
// own working tree. Before cleanup the harness snapshots remaining non-ignored
// deliverables onto the harness-owned branch, so agents do not need user-git
// permission just to preserve isolated work. We do NOT auto-merge back (the
// parent decides) nor sandbox beyond the existing policy. Fail-soft: not-a-repo
// / missing git / creation failure → returns { ok: false } and the caller falls
// back to the original cwd. If preservation fails, callers keep the checkout
// rather than deleting the only copy.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { promisify } from "node:util";
import { machineryGitArgs } from "./gitMachinery.js";
import { readGitWorkTree } from "./gitBranch.js";

/** Host-side machinery git: repo hooks never apply to runtime-internal
 * snapshot/worktree operations (and must not execute at host privilege). */
const execFileGit = (args: string[], opts: { cwd?: string; timeout?: number; maxBuffer?: number; input?: string }) =>
  execFileP("git", machineryGitArgs(args), opts) as unknown as Promise<{
    stdout: string;
    stderr: string;
  }>;

const execFileP = promisify(execFile);

const GIT_TIMEOUT_MS = 15_000;

interface WorktreeCreateOptions {
  /** The repo root / cwd to create the worktree from. Must be inside a git
   * working tree. */
  cwd: string;
  /** Human-readable label folded into the branch name (sanitised). Helps
   * identify the worktree in `git worktree list`. */
  label?: string;
  /** Optional base ref to create the worktree from. Defaults to "HEAD" of
   * the current branch. Must be a valid git ref (branch, tag, commit). */
  baseRef?: string;
  /** Override the parent directory for the worktree. Defaults to a fresh
   * temp dir under the OS tmpdir. Useful for tests. */
  parentDir?: string;
}

export interface WorktreeHandle {
  /** Absolute path to the new worktree's working directory. The sub-agent
   * runs with this as its `cwd`. */
  path: string;
  /** The branch name created for this worktree (`cp-subagent-<id>`). */
  branch: string;
  /** The base ref the worktree was created from. */
  baseRef: string;
  /** Resolved commit of `baseRef` at creation time. `baseRef` is often the
   * moving name "HEAD", so the immutable sha is required to measure the work
   * after the worktree branch itself advances. Optional only for handles
   * reconstructed from older persisted metadata. */
  baseSha?: string | undefined;
  /** The original repo root (for diffing / merging back later). */
  repoRoot: string;
}

type WorktreeCreateResult =
  | { ok: true; worktree: WorktreeHandle }
  | { ok: false; reason: "not-a-repo"; message: string }
  | { ok: false; reason: "create-failed"; message: string };

type WorktreeRemoveResult = { ok: true } | { ok: false; message: string };

/** Resolve the absolute repo root for `cwd`, or return null if not a git
 * repo / git unavailable. */
export async function resolveRepoRoot(cwd: string): Promise<string | null> {
  try {
    // Honor explicit Git environment overrides with git itself; normal
    // workspaces resolve from `.git`/`gitdir` files without a process spawn.
    if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) {
      const { stdout } = await execFileGit(["rev-parse", "--show-toplevel"], {
        cwd,
        timeout: GIT_TIMEOUT_MS,
      });
      const root = stdout.trim();
      return root.length > 0 ? (process.platform === "win32" ? normalize(root) : root) : null;
    }
    const tree = readGitWorkTree(cwd);
    if (!tree) return null;
    return process.platform === "win32" ? normalize(tree.root) : tree.root;
  } catch {
    return null;
  }
}

/** Create a linked git worktree on a fresh branch. The worktree shares the
 * repo's object database but has its own working tree + index. Returns a
 * handle the caller uses as the sub-agent's cwd, and later passes to
 * `removeWorktree` for cleanup. */
export async function createWorktree(opts: WorktreeCreateOptions): Promise<WorktreeCreateResult> {
  const repoRoot = await resolveRepoRoot(opts.cwd);
  if (!repoRoot) {
    return {
      ok: false,
      reason: "not-a-repo",
      message: `cwd is not inside a git working tree (or git is unavailable): ${opts.cwd}`,
    };
  }
  const baseRef = opts.baseRef ?? "HEAD";
  let baseSha: string;
  try {
    const { stdout } = await execFileGit(["rev-parse", `${baseRef}^{commit}`], {
      cwd: repoRoot,
      timeout: GIT_TIMEOUT_MS,
    });
    baseSha = stdout.trim();
  } catch (err) {
    return {
      ok: false,
      reason: "create-failed",
      message: `git rev-parse ${baseRef} failed: ${(err as Error).message ?? String(err)}`,
    };
  }
  // Sanitise the label: lowercase alnum + dashes only, capped at 20 chars.
  const safeLabel =
    (opts.label ?? "subagent")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20) || "subagent";
  const id = randomUUID().slice(0, 8);
  const branch = `cp-${safeLabel}-${id}`;
  // Worktree path: a temp dir we create, then `git worktree add` into a
  // subdirectory. Using a fresh temp parent avoids collisions and keeps
  // worktrees out of the user's repo tree.
  const parent = opts.parentDir
    ? isAbsolute(opts.parentDir)
      ? opts.parentDir
      : resolve(opts.cwd, opts.parentDir)
    : mkdtempSync(join(tmpdir(), "cp-worktree-"));
  const worktreePath = join(parent, branch);
  try {
    // `git worktree add -b <new-branch> <path> <base-ref>` creates the
    // branch and checks it out in the new worktree in one shot.
    await execFileGit(["worktree", "add", "-b", branch, worktreePath, baseSha], { cwd: repoRoot, timeout: GIT_TIMEOUT_MS });
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    // Clean up the empty temp parent we created (best-effort).
    if (!opts.parentDir) {
      try {
        rmSync(parent, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    return {
      ok: false,
      reason: "create-failed",
      message: `git worktree add failed: ${msg}`,
    };
  }
  return {
    ok: true,
    worktree: {
      path: worktreePath,
      branch,
      baseRef,
      baseSha,
      repoRoot,
    },
  };
}

/** Re-attach to a sub-agent's prior worktree on a continue, so it resumes on
 * its own branch (with its earlier commits) instead of branching from a fresh
 * HEAD. Resolution order:
 *  1. If the recorded path still exists AND is a live worktree checked out on
 *     the recorded branch → reuse it in place.
 *  2. Else, if the branch still exists → add a fresh worktree checked out on
 *     that existing branch (so prior commits carry over).
 *  3. Else → not reusable; the caller creates a brand-new worktree.
 * Fail-soft: any git error yields { ok: false } and the caller recreates. */
export async function attachWorktree(prior: {
  path: string;
  branch: string;
  baseRef: string;
  baseSha?: string | undefined;
  repoRoot: string;
}): Promise<{ ok: true; worktree: WorktreeHandle; reused: boolean } | { ok: false; message: string }> {
  const repoRoot = (await resolveRepoRoot(prior.repoRoot)) ?? prior.repoRoot;
  // 1. Reuse the existing checkout if it is still a live worktree on the branch.
  if (existsSync(prior.path)) {
    try {
      const { stdout } = await execFileGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: prior.path, timeout: GIT_TIMEOUT_MS });
      if (stdout.trim() === prior.branch) {
        return {
          ok: true,
          reused: true,
          worktree: {
            path: prior.path,
            branch: prior.branch,
            baseRef: prior.baseRef,
            ...(prior.baseSha ? { baseSha: prior.baseSha } : {}),
            repoRoot,
          },
        };
      }
    } catch {
      /* not a live worktree; fall through to re-create from the branch */
    }
  }
  // 2. Re-create a worktree checked out on the existing branch.
  const branchExists = await execFileGit(["rev-parse", "--verify", "--quiet", `refs/heads/${prior.branch}`], { cwd: repoRoot, timeout: GIT_TIMEOUT_MS })
    .then(() => true)
    .catch(() => false);
  if (!branchExists) {
    return {
      ok: false,
      message: `prior branch ${prior.branch} no longer exists`,
    };
  }
  const parent = mkdtempSync(join(tmpdir(), "cp-worktree-"));
  const worktreePath = join(parent, prior.branch);
  try {
    // `git worktree add <path> <branch>` checks out the EXISTING branch (no -b),
    // so the sub-agent's prior commits come back.
    await execFileGit(["worktree", "add", worktreePath, prior.branch], {
      cwd: repoRoot,
      timeout: GIT_TIMEOUT_MS,
    });
  } catch (err) {
    try {
      rmSync(parent, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      message: `git worktree add (reattach) failed: ${(err as Error).message}`,
    };
  }
  return {
    ok: true,
    reused: false,
    worktree: {
      path: worktreePath,
      branch: prior.branch,
      baseRef: prior.baseRef,
      ...(prior.baseSha ? { baseSha: prior.baseSha } : {}),
      repoRoot,
    },
  };
}

/** Remove a worktree checkout and optionally delete its branch. Callers are
 * expected to snapshot deliverable work first; `--force` is still used so a
 * clean post-snapshot checkout cannot block cleanup. Set `keepBranch: true`
 * when the snapshot showed deliverable commits that the parent may review or
 * merge later. */
export async function removeWorktree(handle: WorktreeHandle, opts: { keepBranch?: boolean } = {}): Promise<WorktreeRemoveResult> {
  // `git worktree remove --force <path>` removes the working tree.
  try {
    await execFileGit(["worktree", "remove", "--force", handle.path], {
      cwd: handle.repoRoot,
      timeout: GIT_TIMEOUT_MS,
    });
  } catch (err) {
    // Fall back to a plain filesystem removal if git refuses (e.g. the
    // worktree was already moved/deleted out of band).
    if (existsSync(handle.path)) {
      try {
        rmSync(handle.path, { recursive: true, force: true });
      } catch {
        /* fall through to branch cleanup */
      }
    }
    // Don't return early — still try to delete the branch.
    void err;
  }
  if (!opts.keepBranch) {
    try {
      await execFileGit(["branch", "-D", handle.branch], {
        cwd: handle.repoRoot,
        timeout: GIT_TIMEOUT_MS,
      });
    } catch {
      /* branch may already be gone, or be checked out elsewhere — non-fatal */
    }
  }
  // Prune the worktree metadata so `git worktree list` stays clean.
  try {
    await execFileGit(["worktree", "prune"], {
      cwd: handle.repoRoot,
      timeout: GIT_TIMEOUT_MS,
    });
  } catch {
    /* non-fatal */
  }
  // Best-effort: remove the temp parent dir if it's now empty.
  try {
    const parent = join(handle.path, "..");
    // rmSync with recursive:false + force only removes if empty.
    rmSync(parent, { recursive: false, force: true });
  } catch {
    /* not empty or already gone — fine */
  }
  return { ok: true };
}

export interface WorktreeSnapshotResult {
  /** Whether the branch contains deliverable changes relative to its base. */
  changed: boolean;
  /** True when this call created a new snapshot commit for uncommitted work. */
  snapshotCreated: boolean;
  /** HEAD commit containing the deliverable when `changed` is true. */
  commitSha?: string;
  /** Diff stat from the immutable creation base to the deliverable HEAD. */
  diffStat: string;
  /** Present when preservation failed; callers must not delete the worktree. */
  error?: string;
}

const SNAPSHOT_AUTHOR = ["-c", "user.name=CodePilot Agent", "-c", "user.email=codepilot-agent@localhost"];

async function resolveWorktreeBaseSha(handle: WorktreeHandle): Promise<string | undefined> {
  if (handle.baseSha) return handle.baseSha;
  if (handle.baseRef === "HEAD") return undefined;
  try {
    const { stdout } = await execFileGit(["rev-parse", `${handle.baseRef}^{commit}`], { cwd: handle.repoRoot, timeout: GIT_TIMEOUT_MS });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Preserve all deliverable work in a worktree before its checkout is removed.
 * Uncommitted and untracked files are committed onto the harness-owned branch
 * with command-local identity (no git config is changed). Existing agent-made
 * commits are detected too. On any failure the result carries `error`; callers
 * must keep the worktree rather than silently deleting the only copy. */
export async function snapshotWorktreeChanges(handle: WorktreeHandle, opts: { message?: string } = {}): Promise<WorktreeSnapshotResult> {
  const message = opts.message ?? "codepilot: snapshot isolated agent worktree";
  try {
    const baseSha = await resolveWorktreeBaseSha(handle);
    const diffFromBase = async (): Promise<string | undefined> => {
      if (!baseSha) return undefined;
      try {
        const { stdout } = await execFileGit(["diff", "--stat", baseSha, "HEAD"], { cwd: handle.path, timeout: GIT_TIMEOUT_MS });
        return stdout.trim();
      } catch {
        return undefined;
      }
    };
    const headSha = async (): Promise<string | undefined> => {
      try {
        const { stdout } = await execFileGit(["rev-parse", "HEAD"], {
          cwd: handle.path,
          timeout: GIT_TIMEOUT_MS,
        });
        return stdout.trim() || undefined;
      } catch {
        return undefined;
      }
    };
    const { stdout: status } = await execFileGit(["status", "--porcelain", "--untracked-files=all"], { cwd: handle.path, timeout: GIT_TIMEOUT_MS });

    if (status.trim() === "") {
      const diffStat = await diffFromBase();
      // Older persisted handles may not know the immutable base sha. Treat an
      // unknown/unmeasurable diff as changed so cleanup never deletes a branch
      // that might contain the only committed deliverable.
      const changed = diffStat === undefined || diffStat.length > 0;
      const commitSha = changed ? await headSha() : undefined;
      return {
        changed,
        snapshotCreated: false,
        ...(commitSha !== undefined ? { commitSha } : {}),
        diffStat: diffStat ?? "",
      };
    }

    await execFileGit(["add", "-A"], {
      cwd: handle.path,
      timeout: GIT_TIMEOUT_MS,
    });
    await execFileGit([...SNAPSHOT_AUTHOR, "commit", "-q", "--no-verify", "-m", message], { cwd: handle.path, timeout: GIT_TIMEOUT_MS });
    const commitSha = await headSha();
    return {
      changed: true,
      snapshotCreated: true,
      ...(commitSha ? { commitSha } : {}),
      diffStat: (await diffFromBase()) ?? "",
    };
  } catch (err) {
    return {
      // Conservative: preservation failed while the checkout may contain the
      // only copy of the work. The caller uses this to avoid destructive cleanup.
      changed: true,
      snapshotCreated: false,
      diffStat: "",
      error: (err as Error).message ?? String(err),
    };
  }
}

export type WorktreeMergeResult =
  | { ok: true; merged: boolean }
  | {
      ok: false;
      reason: "conflict" | "parent-dirty" | "merge-failed";
      message: string;
      conflicts?: string[];
    };

/** Merge a finished worktree branch into the parent checkout. Conflicts abort
 * the merge so the parent tree is restored; nothing is overwritten silently. */
export async function mergeWorktree(handle: WorktreeHandle): Promise<WorktreeMergeResult> {
  try {
    const { stdout: parentStatus } = await execFileGit(["status", "--porcelain", "--untracked-files=all"], { cwd: handle.repoRoot, timeout: GIT_TIMEOUT_MS });
    const { stdout: changed } = await execFileGit(["diff", "--name-only", `${handle.baseSha ?? handle.baseRef}...${handle.branch}`], {
      cwd: handle.repoRoot,
      timeout: GIT_TIMEOUT_MS,
    });
    const branchFiles = new Set(
      changed
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean),
    );
    const dirty = parentStatus
      .split("\n")
      .map((l) => l.replace(/\r$/, ""))
      .filter((l) => l.length >= 4);
    const overlapping = dirty
      .map((line) => {
        let path = line.slice(3).trim();
        const arrow = path.indexOf(" -> ");
        if (arrow >= 0) path = path.slice(arrow + 4).trim();
        if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
        return path;
      })
      .filter((path) => branchFiles.has(path));
    if (overlapping.length > 0) {
      return {
        ok: false,
        reason: "parent-dirty",
        message: `parent checkout has uncommitted changes that overlap the worktree branch: ${overlapping.join(", ")}`,
        conflicts: overlapping,
      };
    }
    const { stdout: head } = await execFileGit(["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: handle.repoRoot,
      timeout: GIT_TIMEOUT_MS,
    });
    void head;
    try {
      await execFileGit(["merge", "--no-edit", "--no-ff", handle.branch], {
        cwd: handle.repoRoot,
        timeout: GIT_TIMEOUT_MS,
      });
      return { ok: true, merged: true };
    } catch (err) {
      let conflicts: string[] = [];
      try {
        const { stdout } = await execFileGit(["diff", "--name-only", "--diff-filter=U"], {
          cwd: handle.repoRoot,
          timeout: GIT_TIMEOUT_MS,
        });
        conflicts = stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
      } catch {
        /* merge may have failed before conflict markers */
      }
      try {
        await execFileGit(["merge", "--abort"], {
          cwd: handle.repoRoot,
          timeout: GIT_TIMEOUT_MS,
        });
      } catch {
        /* abort is best-effort after a failed merge */
      }
      return {
        ok: false,
        reason: conflicts.length > 0 ? "conflict" : "merge-failed",
        message: (err as Error).message ?? String(err),
        ...(conflicts.length > 0 ? { conflicts } : {}),
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: "merge-failed",
      message: (err as Error).message ?? String(err),
    };
  }
}

/** Linked worktrees whose directories no longer exist (prunable entries). */
export async function listLeftoverWorktrees(repoRoot: string): Promise<string[]> {
  const leftovers: string[] = [];
  try {
    const { stdout } = await execFileGit(["worktree", "list", "--porcelain"], {
      cwd: repoRoot,
      timeout: GIT_TIMEOUT_MS,
    });
    let path: string | undefined;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      // `git worktree list --porcelain` emits `prunable` with an optional
      // reason suffix (`prunable gitdir file points to ...`).
      if ((line === "prunable" || line.startsWith("prunable ")) && path) leftovers.push(path);
      if (line === "") path = undefined;
    }
  } catch {
    return leftovers;
  }
  return leftovers;
}

/** Prune stale linked-worktree metadata and remove leftover temp checkout
 * directories whose checkout is already gone. Only prunable entries are
 * touched — live/foreign worktrees and their branches stay intact. */
export async function cleanupLeftoverWorktrees(repoRoot: string): Promise<string[]> {
  const leftovers = await listLeftoverWorktrees(repoRoot);
  for (const path of leftovers) {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      /* best-effort temp checkout cleanup */
    }
  }
  try {
    await execFileGit(["worktree", "prune"], {
      cwd: repoRoot,
      timeout: GIT_TIMEOUT_MS,
    });
  } catch {
    /* non-fatal: pruning is best-effort cleanup */
  }
  return leftovers;
}

/** Summarise the changes a sub-agent made in a worktree, as a unified diff
 * stat. Useful for appending to the conclusion so the parent knows what
 * the sub-agent did. Returns an empty string if the tree is clean. */
export async function worktreeDiffStat(handle: WorktreeHandle): Promise<string> {
  try {
    const { stdout } = await execFileGit(["diff", "--stat", "HEAD"], {
      cwd: handle.path,
      timeout: GIT_TIMEOUT_MS,
    });
    return stdout.trim();
  } catch {
    return "";
  }
}

/** True if `git` is invocable from `cwd`. Used by the task tool to decide
 * whether worktree isolation is even an option. */
export async function isGitAvailable(cwd: string): Promise<boolean> {
  const root = await resolveRepoRoot(cwd);
  return root !== null;
}

/** The set of files with working-tree changes at `cwd` (staged, unstaged, or
 * untracked), as repo-root-relative paths from `git status --porcelain`. This
 * is tool-agnostic git evidence: a file changed via `bash`/`sed -i` shows up
 * here even though no write-tool call named it. Returns an empty set when `cwd`
 * is not a git repo or git fails (the caller then relies on tool-path evidence
 * alone). */
export async function gitTouchedFiles(cwd: string): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const { stdout } = await execFileGit(["status", "--porcelain", "--untracked-files=all"], { cwd, timeout: GIT_TIMEOUT_MS });
    for (const line of stdout.split("\n")) {
      // Porcelain v1: "XY <path>" (or "XY <old> -> <new>" for renames).
      const trimmed = line.replace(/\r$/, "");
      if (trimmed.length < 4) continue;
      let path = trimmed.slice(3).trim();
      const arrow = path.indexOf(" -> ");
      if (arrow >= 0) path = path.slice(arrow + 4).trim();
      // Strip surrounding quotes git adds for paths with special chars.
      if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
      if (path.length > 0) out.add(path);
    }
  } catch {
    /* not a git repo or git failed — tool-path evidence only */
  }
  return out;
}
