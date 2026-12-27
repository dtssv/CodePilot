// File-level merge of isolated team-member worktrees into one integration
// worktree. Members of a per-member-isolated team each work on their own
// branch (all forked from the same base commit); this module computes every
// member's real change set with git plumbing (never tool-call bookkeeping),
// applies single-member files wholesale, and runs a per-file three-way merge
// (`git merge-file`) for files several members touched. Files whose hunks
// overlap keep standard git conflict markers and surface as structured
// conflicts — never silently last-writer-wins.

import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { createWorktree, snapshotWorktreeChanges, type WorktreeHandle } from "@codepilot/platform/worktree.js";

const execFileP = promisify(execFile);

/** Host-side machinery git: repo hooks never apply to merge-integration
 * operations (and must not execute at host privilege). */
function machineryGit(args: string[]): string[] {
  return ["-c", "core.hooksPath=/dev/null", ...args];
}
const GIT_TIMEOUT_MS = 15_000;

/** One member's finished, snapshotted worktree. */
interface MemberMergeInput {
  name: string;
  worktree: WorktreeHandle;
  /** HEAD after the member's snapshot commit. Absent → the member changed
   * nothing (or the snapshot failed and preservation already surfaced). */
  commitSha?: string | undefined;
}

type FileMergeResolution =
  | "single-member" // exactly one member touched it — applied as-is
  | "auto-merged" // several members, hunks disjoint — merged cleanly
  | "conflict-markers" // overlapping hunks — result carries git conflict markers
  | "conflict-modify-delete" // one member edited, another deleted — edit kept
  | "conflict-binary"; // unmergeable binary — first member's version kept

interface FileMergeOutcome {
  path: string;
  members: string[];
  resolution: FileMergeResolution;
}

/** A file whose final content needed a decision git could not make cleanly. */
interface TeamMergeConflict {
  path: string;
  members: string[];
  resolution: FileMergeResolution;
}

export interface TeamFileMergeResult {
  ok: boolean;
  /** The committed integration worktree — the team's file-level deliverable.
   * Only present when the merge ran. The caller owns cleanup. */
  worktree?: WorktreeHandle | undefined;
  commitSha?: string | undefined;
  /** `git diff --stat base..HEAD` of the integration commit — what the merged
   * deliverable contains relative to the base every member forked from. */
  diffStat?: string | undefined;
  outcomes: FileMergeOutcome[];
  conflicts: TeamMergeConflict[];
  notes: string[];
  error?: string | undefined;
}

interface FileAction {
  action: "added" | "modified" | "deleted";
  member: string;
  sha: string;
}

async function git(args: string[], cwd: string): Promise<{ stdout: string; code: number }> {
  try {
    const { stdout } = await execFileP("git", machineryGit(args), {
      cwd,
      timeout: GIT_TIMEOUT_MS,
    });
    return { stdout, code: 0 };
  } catch (err) {
    const e = err as { code?: number | undefined; stdout?: string | undefined };
    return {
      stdout: e.stdout ?? "",
      code: typeof e.code === "number" ? e.code : 1,
    };
  }
}

/** Parse `git diff --name-status -z` output into per-file actions. A status
 * is followed by one path (A/M/D/T/U) or two paths for rename/copy
 * (R###/C###). A rename is delete-old + add-new; a copy leaves the source in
 * place and adds the destination. */
export function parseNameStatusZ(stdout: string, memberName: string, memberSha: string): Map<string, FileAction> {
  const out = new Map<string, FileAction>();
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath === undefined || newPath === undefined) break;
      if (status.startsWith("R") && oldPath !== newPath) {
        out.set(oldPath, { action: "deleted", member: memberName, sha: memberSha });
      }
      if (newPath) out.set(newPath, { action: "added", member: memberName, sha: memberSha });
      continue;
    }
    const path = tokens[i++];
    if (path === undefined) break;
    if (!path) continue;
    const action = status.startsWith("A") ? "added" : status.startsWith("D") ? "deleted" : "modified";
    out.set(path, { action, member: memberName, sha: memberSha });
  }
  return out;
}

/** `git diff --name-status -z base..sha` parsed into per-file actions.
 * Runs in the integration worktree — every worktree of the repo shares one
 * object store, so member commits are visible here. */
async function memberChangeSet(cwd: string, baseSha: string, memberSha: string, memberName: string): Promise<Map<string, FileAction>> {
  const { stdout, code } = await git(["diff", "--name-status", "-z", baseSha, memberSha], cwd);
  if (code !== 0) return new Map();
  return parseNameStatusZ(stdout, memberName, memberSha);
}

/** Content of `path` at `sha`, or null when the file does not exist there. */
async function fileContentAt(cwd: string, sha: string, path: string): Promise<Buffer | null> {
  try {
    const { stdout } = await execFileP("git", machineryGit(["show", `${sha}:${path}`]), {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout as unknown as Buffer;
  } catch {
    return null;
  }
}

/** Three-way merge one file's versions with `git merge-file`. Returns the
 * merged content plus whether conflict markers were needed, or null when the
 * merge could not run at all (binary / size / IO). Chained for >2 members:
 * each pass merges the next member's version into the accumulated result. */
function threeWayMerge(baseContent: Buffer, versions: Array<{ member: string; content: Buffer }>): { content: Buffer; conflicted: boolean } | null {
  const dir = mkdtempSync(join(tmpdir(), "cp-merge-file-"));
  try {
    const baseFile = join(dir, "base");
    const curFile = join(dir, "current");
    const incFile = join(dir, "incoming");
    writeFileSync(baseFile, baseContent);
    writeFileSync(curFile, versions[0]!.content);
    let conflicted = false;
    for (let i = 1; i < versions.length; i++) {
      writeFileSync(incFile, versions[i]!.content);
      // merge-file edits `current` in place; exit code = number of conflicts
      // (negative/255 on real failure). Labels name the member, so conflict
      // markers in the merged tree say WHO produced each side.
      const r = execFileSync2("git", ["merge-file", "-L", versions[0]!.member, "-L", "base", "-L", versions[i]!.member, curFile, baseFile, incFile]);
      if (r === null) return null; // could not run at all
      if (r > 0) conflicted = true;
      if (r < 0) return null;
    }
    return { content: readFileSync(curFile), conflicted };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

import { execFileSync } from "node:child_process";

function execFileSync2(cmd: string, args: string[]): number | null {
  try {
    execFileSync(cmd, args, { stdio: "pipe", timeout: GIT_TIMEOUT_MS });
    return 0;
  } catch (err) {
    const status = (err as { status?: number | undefined }).status;
    return typeof status === "number" ? status : null;
  }
}

/** Apply one file's per-member actions into the integration worktree,
 * recording its outcome and any conflict. */
async function applyFileActions(args: {
  cwd: string;
  baseSha: string;
  path: string;
  actions: FileAction[];
  outcomes: FileMergeOutcome[];
  conflicts: TeamMergeConflict[];
  notes: string[];
}): Promise<void> {
  const { cwd, baseSha, path, actions, outcomes, conflicts, notes } = args;
  const memberNames = actions.map((a) => a.member);

  if (actions.length === 1) {
    const a = actions[0]!;
    if (a.action === "deleted") {
      await git(["rm", "-q", "--ignore-unmatch", "--", path], cwd);
    } else {
      await git(["checkout", a.sha, "--", path], cwd);
    }
    outcomes.push({
      path,
      members: memberNames,
      resolution: "single-member",
    });
    return;
  }

  // --- multi-member file ------------------------------------------
  const deleters = actions.filter((a) => a.action === "deleted");
  const editors = actions.filter((a) => a.action !== "deleted");
  if (editors.length === 0) {
    // Several members deleted the same file — they agree, no conflict.
    await git(["rm", "-q", "--ignore-unmatch", "--", path], cwd);
    outcomes.push({
      path,
      members: memberNames,
      resolution: "single-member",
    });
    return;
  }
  if (deleters.length > 0) {
    // Modify/delete (or add/delete) never auto-resolves: keep the edited
    // content, record who wanted it gone.
    const keeper = editors[0]!;
    await git(["checkout", keeper.sha, "--", path], cwd);
    outcomes.push({
      path,
      members: memberNames,
      resolution: "conflict-modify-delete",
    });
    conflicts.push({
      path,
      members: memberNames,
      resolution: "conflict-modify-delete",
    });
    return;
  }

  // Everyone edited (or added). Materialise each version and merge.
  const baseContent = (await fileContentAt(cwd, baseSha, path)) ?? Buffer.alloc(0);
  const versions: Array<{ member: string; content: Buffer }> = [];
  let fetchFailed = false;
  for (const a of actions) {
    const content = await fileContentAt(cwd, a.sha, path);
    if (content === null) {
      fetchFailed = true;
      break;
    }
    versions.push({ member: a.member, content });
  }
  if (fetchFailed) {
    // Defensive: the diff said the file exists at that sha. Treat as a
    // binary-grade conflict: keep the first member's version wholesale.
    await git(["checkout", actions[0]!.sha, "--", path], cwd);
    outcomes.push({
      path,
      members: memberNames,
      resolution: "conflict-binary",
    });
    conflicts.push({
      path,
      members: memberNames,
      resolution: "conflict-binary",
    });
    notes.push(`${path}: a member version could not be read; kept ${actions[0]!.member}'s version`);
    return;
  }

  // Identical versions merge trivially — members agree.
  const distinct = new Set(versions.map((v) => v.content.toString("base64")));
  if (distinct.size === 1) {
    await git(["checkout", actions[0]!.sha, "--", path], cwd);
    outcomes.push({
      path,
      members: memberNames,
      resolution: "single-member",
    });
    return;
  }

  // Binary content cannot be line-merged: git merge-file on raw bytes can
  // still emit text conflict markers and corrupt the file. Detect NUL bytes
  // (git's own binary heuristic window) and keep the first member's copy.
  const binary = [baseContent, ...versions.map((v) => v.content)].some((buf) => buf.subarray(0, 8000).includes(0));
  if (binary) {
    await git(["checkout", actions[0]!.sha, "--", path], cwd);
    outcomes.push({
      path,
      members: memberNames,
      resolution: "conflict-binary",
    });
    conflicts.push({
      path,
      members: memberNames,
      resolution: "conflict-binary",
    });
    notes.push(`${path}: binary content differs across members; kept ${actions[0]!.member}'s version`);
    return;
  }

  const merged = threeWayMerge(baseContent, versions);
  if (merged === null) {
    await git(["checkout", actions[0]!.sha, "--", path], cwd);
    outcomes.push({
      path,
      members: memberNames,
      resolution: "conflict-binary",
    });
    conflicts.push({
      path,
      members: memberNames,
      resolution: "conflict-binary",
    });
    notes.push(`${path}: binary or unmergeable; kept ${actions[0]!.member}'s version`);
    return;
  }
  const targetFile = join(cwd, path);
  mkdirSync(dirname(targetFile), { recursive: true });
  writeFileSync(targetFile, merged.content);
  await git(["add", "--", path], cwd);
  if (merged.conflicted) {
    outcomes.push({
      path,
      members: memberNames,
      resolution: "conflict-markers",
    });
    conflicts.push({
      path,
      members: memberNames,
      resolution: "conflict-markers",
    });
  } else {
    outcomes.push({
      path,
      members: memberNames,
      resolution: "auto-merged",
    });
  }
}

/**
 * Merge isolated member worktrees into one integration worktree.
 *
 * Deterministic order: members apply in the order given. Single-member files
 * are taken wholesale. Multi-member files go through `git merge-file` —
 * disjoint hunks merge silently, overlapping hunks produce the standard
 * marker-laden file plus a structured conflict entry. Modify/delete keeps the
 * edited version (content preservation beats deletion when in doubt) and
 * records a conflict. Nothing is ever silently overwritten: every file in the
 * result carries an outcome explaining exactly whose content it is.
 */
export async function mergeMemberWorktrees(
  members: MemberMergeInput[],
  opts: {
    cwd: string;
    baseSha?: string | undefined;
    label?: string | undefined;
  },
): Promise<TeamFileMergeResult> {
  const notes: string[] = [];
  const outcomes: FileMergeOutcome[] = [];
  const conflicts: TeamMergeConflict[] = [];
  const active = members.filter((m) => m.commitSha);
  if (active.length === 0) {
    return {
      ok: true,
      outcomes,
      conflicts,
      notes: ["no member produced changes; nothing to merge"],
    };
  }
  const baseSha = opts.baseSha ?? active[0]!.worktree.baseSha;
  if (!baseSha) {
    return {
      ok: false,
      outcomes,
      conflicts,
      notes,
      error: "no common base commit known — cannot merge",
    };
  }

  const wt = await createWorktree({
    cwd: opts.cwd,
    label: opts.label ?? "team-merge",
    baseRef: baseSha,
  });
  if (!wt.ok) {
    return {
      ok: false,
      outcomes,
      conflicts,
      notes,
      error: `integration worktree: ${wt.message}`,
    };
  }
  const target = wt.worktree;
  const cleanupOnFailure = async (): Promise<void> => {
    // The integration worktree contains only derived content (members keep
    // their own branches), so failure cleanup never destroys unique work.
    const { removeWorktree } = await import("@codepilot/platform/worktree.js");
    await removeWorktree(target, { keepBranch: false }).catch(() => undefined);
  };

  try {
    // 1. Gather real change sets from git, not tool bookkeeping.
    const perFile = new Map<string, FileAction[]>();
    for (const m of active) {
      const changes = await memberChangeSet(target.path, baseSha, m.commitSha!, m.name);
      for (const [path, action] of changes) {
        const list = perFile.get(path) ?? [];
        list.push(action);
        perFile.set(path, list);
      }
    }

    // 2. Apply file by file in sorted order for deterministic output.
    const paths = [...perFile.keys()].sort();
    for (const path of paths) {
      await applyFileActions({
        cwd: target.path,
        baseSha,
        path,
        actions: perFile.get(path)!,
        outcomes,
        conflicts,
        notes,
      });
    }

    // 3. Commit the integration tree (even when empty: the commit records the
    // merge base identity for downstream consumers).
    await git(["add", "-A"], target.path);
    const snapshot = await snapshotWorktreeChanges(target, {
      message: "codepilot: merge isolated team member worktrees",
    });
    if (snapshot.error) {
      notes.push(`integration commit failed (${snapshot.error}); merged tree left in place`);
    }
    const headSha = snapshot.commitSha ?? (await git(["rev-parse", "HEAD"], target.path)).stdout.trim();
    const diffStat = headSha ? (await git(["diff", "--stat", baseSha, "HEAD"], target.path)).stdout.trim() : "";
    return {
      ok: true,
      worktree: target,
      ...(headSha ? { commitSha: headSha } : {}),
      ...(diffStat ? { diffStat } : {}),
      outcomes,
      conflicts,
      notes,
    };
  } catch (err) {
    await cleanupOnFailure();
    return {
      ok: false,
      outcomes,
      conflicts,
      notes,
      error: (err as Error).message ?? String(err),
    };
  }
}
