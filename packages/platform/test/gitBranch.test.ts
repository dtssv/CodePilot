import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readGitBranchFromDir, readGitWorkTree } from "../src/gitBranch.js";
import { removeTempTree } from "./tempTree.js";

describe("readGitBranchFromDir", () => {
  it("walks up to .git/HEAD and reads symbolic branches", () => {
    const dir = mkdtempSync(join(tmpdir(), "branch-"));
    try {
      mkdirSync(join(dir, ".git"));
      writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/feature/x\n");
      mkdirSync(join(dir, "nested", "deeper"), { recursive: true });
      expect(readGitBranchFromDir(join(dir, "nested", "deeper"))).toBe("feature/x");
      expect(readGitBranchFromDir(dir)).toBe("feature/x");
      const root = realpathSync(dir);
      expect(readGitWorkTree(join(dir, "nested", "deeper"))).toEqual({
        root,
        gitDir: join(root, ".git"),
        commonDir: join(root, ".git"),
        prefix: "nested/deeper",
        branch: "feature/x",
      });
    } finally {
      removeTempTree(dir);
    }
  });

  it("returns HEAD for detached commits and follows gitdir pointer files", () => {
    const dir = mkdtempSync(join(tmpdir(), "branch-wt-"));
    try {
      const gitDir = join(dir, "actual-gitdir");
      mkdirSync(gitDir);
      writeFileSync(join(gitDir, "HEAD"), "0123456789012345678901234567890123456789\n");
      const wt = join(dir, "worktree");
      mkdirSync(wt);
      writeFileSync(join(wt, ".git"), `gitdir: ${gitDir}\n`);
      expect(readGitBranchFromDir(wt)).toBe("HEAD");
      expect(readGitWorkTree(wt)).toMatchObject({
        root: realpathSync(wt),
        commonDir: realpathSync(gitDir),
        prefix: "",
        branch: "HEAD",
      });
    } finally {
      removeTempTree(dir);
    }
  });

  it("returns undefined outside a work tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "branch-none-"));
    try {
      expect(readGitBranchFromDir(dir)).toBeUndefined();
    } finally {
      removeTempTree(dir);
    }
  });
});
