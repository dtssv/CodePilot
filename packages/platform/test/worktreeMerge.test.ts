import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createWorktree, mergeWorktree, removeWorktree, snapshotWorktreeChanges } from "@codepilot/platform/worktree.js";
import { removeTempTree } from "./tempTree.js";

function initRepo(dir: string): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@test",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@test",
  };
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      env,
      stdio: ["ignore", "ignore", "ignore"],
    });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@test"]);
  git(["config", "core.autocrlf", "false"]);
  writeFileSync(join(dir, "README.md"), "# test\n");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "init"]);
}

let tmp: string;
let repo: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "cp-wt-merge-"));
  repo = join(tmp, "repo");
  mkdirSync(repo, { recursive: true });
  initRepo(repo);
});

afterEach(() => {
  removeTempTree(tmp);
});

describe("mergeWorktree", () => {
  it("merges a clean worktree branch without dropping parent files", async () => {
    const created = await createWorktree({ cwd: repo, label: "clean" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    writeFileSync(join(created.worktree.path, "agent.txt"), "from-agent\n");
    await snapshotWorktreeChanges(created.worktree);
    const merged = await mergeWorktree(created.worktree);
    expect(merged).toEqual({ ok: true, merged: true });
    expect(readFileSync(join(repo, "agent.txt"), "utf-8")).toBe("from-agent\n");
    expect(readFileSync(join(repo, "README.md"), "utf-8")).toBe("# test\n");
    await removeWorktree(created.worktree, { keepBranch: true });
  });

  it("aborts a conflicting merge and leaves the parent file intact", async () => {
    const created = await createWorktree({ cwd: repo, label: "conflict" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    writeFileSync(join(created.worktree.path, "README.md"), "# agent\n");
    await snapshotWorktreeChanges(created.worktree);
    writeFileSync(join(repo, "README.md"), "# parent\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "parent"], {
      cwd: repo,
      stdio: "ignore",
    });
    const merged = await mergeWorktree(created.worktree);
    expect(merged.ok).toBe(false);
    if (merged.ok) return;
    expect(merged.reason).toBe("conflict");
    expect(readFileSync(join(repo, "README.md"), "utf-8")).toBe("# parent\n");
    await removeWorktree(created.worktree, { keepBranch: true });
  });

  it("refuses to merge when the parent has overlapping uncommitted edits", async () => {
    const created = await createWorktree({ cwd: repo, label: "dirty" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    writeFileSync(join(created.worktree.path, "README.md"), "# agent\n");
    await snapshotWorktreeChanges(created.worktree);
    writeFileSync(join(repo, "README.md"), "# dirty-parent\n");
    const merged = await mergeWorktree(created.worktree);
    expect(merged.ok).toBe(false);
    if (merged.ok) return;
    expect(merged.reason).toBe("parent-dirty");
    expect(readFileSync(join(repo, "README.md"), "utf-8")).toBe("# dirty-parent\n");
    await removeWorktree(created.worktree, { keepBranch: true });
  });

  it("merges a binary file and a rename without rewriting unrelated parent files", async () => {
    writeFileSync(join(repo, "keep.txt"), "keep\n");
    execFileSync("git", ["add", "keep.txt"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "keep"], {
      cwd: repo,
      stdio: "ignore",
    });
    const created = await createWorktree({ cwd: repo, label: "binary" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    writeFileSync(join(created.worktree.path, "blob.bin"), Buffer.from([0, 1, 2, 255]));
    execFileSync("git", ["mv", "README.md", "README.moved.md"], {
      cwd: created.worktree.path,
      stdio: "ignore",
    });
    await snapshotWorktreeChanges(created.worktree);
    const merged = await mergeWorktree(created.worktree);
    expect(merged.ok).toBe(true);
    expect(existsSync(join(repo, "blob.bin"))).toBe(true);
    expect(existsSync(join(repo, "README.moved.md"))).toBe(true);
    expect(readFileSync(join(repo, "keep.txt"), "utf-8")).toBe("keep\n");
    await removeWorktree(created.worktree, { keepBranch: true });
  });
});
