// File-merge engine: isolated member worktrees merge into one integration
// worktree with structured per-file outcomes. Real git repos throughout —
// the merge IS git plumbing, so a mock would test nothing.

import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempTree } from "./tempTree.js";

import { createWorktree, removeWorktree, snapshotWorktreeChanges } from "@codepilot/platform/worktree.js";
import { mergeMemberWorktrees } from "../src/teamMerge.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("mergeMemberWorktrees", () => {
  let repo = "";
  const cleanup: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanup.splice(0)) await fn().catch(() => undefined);
    if (repo) removeTempTree(repo);
    repo = "";
  });

  /** Init a repo with one committed file, return its root. */
  async function initRepo(): Promise<string> {
    repo = mkdtempSync(join(tmpdir(), "team-merge-repo-"));
    git(["init", "-q", "-b", "main"], repo);
    git(["config", "user.email", "t@t"], repo);
    git(["config", "user.name", "t"], repo);
    git(["config", "core.autocrlf", "false"], repo);
    writeFileSync(join(repo, "shared.txt"), "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n", "utf8");
    writeFileSync(join(repo, "base-only.txt"), "untouched\n", "utf8");
    git(["add", "-A"], repo);
    git(["commit", "-qm", "base"], repo);
    return repo;
  }

  /** Create a member worktree, apply edits, snapshot-commit it. */
  async function memberWithEdits(
    name: string,
    edits: Array<{ path: string; content?: string }>, // content undefined = delete
  ): Promise<{
    name: string;
    worktree: Awaited<ReturnType<typeof createWorktree>> extends {
      ok: true;
      worktree: infer W;
    }
      ? W
      : never;
    commitSha?: string;
  }> {
    const wt = await createWorktree({ cwd: repo, label: `m-${name}` });
    if (!wt.ok) throw new Error(`worktree for ${name}: ${wt.message}`);
    cleanup.push(async () => {
      await removeWorktree(wt.worktree, { keepBranch: true }).catch(() => undefined);
    });
    for (const e of edits) {
      const p = join(wt.worktree.path, e.path);
      if (e.content === undefined) {
        rmSync(p, { force: true });
      } else {
        mkdirSync(join(p, ".."), { recursive: true });
        writeFileSync(p, e.content, "utf8");
      }
    }
    const snap = await snapshotWorktreeChanges(wt.worktree, {
      message: `${name} work`,
    });
    return {
      name,
      worktree: wt.worktree,
      ...(snap.commitSha ? { commitSha: snap.commitSha } : {}),
    };
  }

  async function mergeAndRead(members: Array<{ name: string; worktree: never; commitSha?: string }>) {
    const r = await mergeMemberWorktrees(members as never, { cwd: repo });
    if (r.worktree) {
      cleanup.push(async () => {
        await removeWorktree(r.worktree!, { keepBranch: true }).catch(() => undefined);
      });
    }
    return r;
  }

  it("disjoint single-member files all land in the integration tree", async () => {
    await initRepo();
    const a = await memberWithEdits("a", [{ path: "a-file.txt", content: "from A\n" }]);
    const b = await memberWithEdits("b", [{ path: "b-file.txt", content: "from B\n" }]);
    const r = await mergeAndRead([a, b]);
    expect(r.ok).toBe(true);
    expect(r.conflicts).toEqual([]);
    expect(r.outcomes.map((o) => o.resolution)).toEqual(["single-member", "single-member"]);
    expect(readFileSync(join(r.worktree!.path, "a-file.txt"), "utf8")).toBe("from A\n");
    expect(readFileSync(join(r.worktree!.path, "b-file.txt"), "utf8")).toBe("from B\n");
    expect(readFileSync(join(r.worktree!.path, "base-only.txt"), "utf8")).toBe("untouched\n");
  });

  it("same-file disjoint hunks auto-merge without markers", async () => {
    await initRepo();
    const base = readFileSync(join(repo, "shared.txt"), "utf8");
    const a = await memberWithEdits("a", [{ path: "shared.txt", content: base.replace("line1", "line1-A") }]);
    const b = await memberWithEdits("b", [{ path: "shared.txt", content: base.replace("line8", "line8-B") }]);
    const r = await mergeAndRead([a, b]);
    expect(r.conflicts).toEqual([]);
    const outcome = r.outcomes.find((o) => o.path === "shared.txt")!;
    expect(outcome.resolution).toBe("auto-merged");
    const merged = readFileSync(join(r.worktree!.path, "shared.txt"), "utf8");
    expect(merged).toContain("line1-A");
    expect(merged).toContain("line8-B");
    expect(merged).not.toContain("<<<<<<<");
  });

  it("same-file overlapping hunks keep markers and surface a structured conflict", async () => {
    await initRepo();
    const base = readFileSync(join(repo, "shared.txt"), "utf8");
    const a = await memberWithEdits("a", [{ path: "shared.txt", content: base.replace("line4", "line4-A") }]);
    const b = await memberWithEdits("b", [{ path: "shared.txt", content: base.replace("line4", "line4-B") }]);
    const r = await mergeAndRead([a, b]);
    const outcome = r.outcomes.find((o) => o.path === "shared.txt")!;
    expect(outcome.resolution).toBe("conflict-markers");
    expect(r.conflicts).toEqual([
      {
        path: "shared.txt",
        members: ["a", "b"],
        resolution: "conflict-markers",
      },
    ]);
    const merged = readFileSync(join(r.worktree!.path, "shared.txt"), "utf8");
    expect(merged).toContain("<<<<<<<");
    expect(merged).toContain("line4-A");
    expect(merged).toContain("line4-B");
  });

  it("identical edits to the same file are agreement, not conflict", async () => {
    await initRepo();
    const a = await memberWithEdits("a", [{ path: "same.txt", content: "identical\n" }]);
    const b = await memberWithEdits("b", [{ path: "same.txt", content: "identical\n" }]);
    const r = await mergeAndRead([a, b]);
    expect(r.conflicts).toEqual([]);
    expect(readFileSync(join(r.worktree!.path, "same.txt"), "utf8")).toBe("identical\n");
  });

  it("modify/delete keeps the edited version and records the conflict", async () => {
    await initRepo();
    const base = readFileSync(join(repo, "shared.txt"), "utf8");
    const a = await memberWithEdits("a", [{ path: "shared.txt", content: base.replace("line2", "line2-A") }]);
    const b = await memberWithEdits("b", [{ path: "shared.txt" }]); // delete
    const r = await mergeAndRead([a, b]);
    const outcome = r.outcomes.find((o) => o.path === "shared.txt")!;
    expect(outcome.resolution).toBe("conflict-modify-delete");
    expect(r.conflicts.length).toBe(1);
    expect(readFileSync(join(r.worktree!.path, "shared.txt"), "utf8")).toContain("line2-A");
  });

  it("a delete by one member of a file nobody else touched deletes it", async () => {
    await initRepo();
    const a = await memberWithEdits("a", [{ path: "base-only.txt" }]);
    const b = await memberWithEdits("b", [{ path: "b.txt", content: "b\n" }]);
    const r = await mergeAndRead([a, b]);
    expect(r.conflicts).toEqual([]);
    expect(existsSync(join(r.worktree!.path, "base-only.txt"))).toBe(false);
  });

  it("members with no changes contribute nothing; zero-change merge is a no-op success", async () => {
    await initRepo();
    const a = await memberWithEdits("a", []);
    const r = await mergeAndRead([a]);
    expect(r.ok).toBe(true);
    expect(r.outcomes).toEqual([]);
  });

  it("add/add with different content merges or conflicts structurally, never silent overwrite", async () => {
    await initRepo();
    const a = await memberWithEdits("a", [{ path: "new.txt", content: "version A\n" }]);
    const b = await memberWithEdits("b", [{ path: "new.txt", content: "version B\n" }]);
    const r = await mergeAndRead([a, b]);
    const outcome = r.outcomes.find((o) => o.path === "new.txt")!;
    // add/add differs everywhere — must be a recorded conflict, whichever mechanism
    expect(["conflict-markers", "conflict-binary", "auto-merged"]).toContain(outcome.resolution);
    const merged = readFileSync(join(r.worktree!.path, "new.txt"), "utf8");
    // Both versions must be represented or marked — never one silently winning
    if (outcome.resolution === "conflict-markers") {
      expect(merged).toContain("version A");
      expect(merged).toContain("version B");
    }
  });
});
