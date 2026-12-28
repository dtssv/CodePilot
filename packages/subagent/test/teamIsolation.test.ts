// Team isolation: per-member isolation is the team default; concurrent writes
// to the same file NEVER overwrite each other; the merge outcome is a
// structured result; shared checkout is explicit opt-in only.
//
// These tests use real git repos and a runner that physically writes files
// into each member's cwd — the isolation guarantee is about the filesystem,
// so the test must exercise the filesystem.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree, listLeftoverWorktrees } from "@codepilot/platform/worktree.js";
import type { SubagentRunResult, SubagentRunSpec } from "@codepilot/subagent/task.js";
import { parseNameStatusZ } from "../src/teamMerge.js";
import { runTeam } from "@codepilot/subagent/teams.js";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempTree } from "./tempTree.js";

function initRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "team-iso-"));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      env,
      stdio: ["ignore", "ignore", "ignore"],
    });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@test"]);
  git(["config", "core.autocrlf", "false"]);
  writeFileSync(join(repo, "shared.txt"), "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  return repo;
}

/** A runner that physically writes the files its member was assigned, into
 * whatever cwd the orchestration gave it — the closest a fake can get to a
 * real editing member. */
function writingRunner(
  writes: Array<{
    match: RegExp;
    files: Array<{ path: string; content: string }>;
  }>,
) {
  const calls: SubagentRunSpec[] = [];
  return {
    calls,
    async run(spec: SubagentRunSpec): Promise<SubagentRunResult> {
      calls.push(spec);
      await new Promise((r) => setTimeout(r, 1));
      for (const w of writes) {
        if (w.match.test(spec.objective)) {
          for (const f of w.files) {
            writeFileSync(join(spec.cwd, f.path), f.content, "utf8");
          }
        }
      }
      return {
        conclusion: `done: ${spec.objective.slice(0, 30)}`,
        steps: 1,
        ok: true,
      } as SubagentRunResult;
    },
  };
}

describe("team per-member isolation (WS9 acceptance)", () => {
  let repo = "";
  afterEach(() => {
    if (repo) removeTempTree(repo);
    repo = "";
  });

  it("default isolation gives every member its own private checkout", async () => {
    repo = initRepo();
    const runner = writingRunner([]);
    const result = await runTeam(
      {
        objective: "g",
        merge_strategy: "concat",
        members: [
          { role: "worker", name: "a", objective: "work-a" },
          { role: "worker", name: "b", objective: "work-b" },
        ],
      },
      { runner, cwd: repo },
    );
    const cwds = runner.calls.map((c) => c.cwd);
    // Two distinct private checkouts, neither of them the parent repo.
    expect(new Set(cwds).size).toBe(2);
    for (const c of cwds) expect(c).not.toBe(repo);
    // And the sandbox re-anchor travels with each private checkout.
    for (const call of runner.calls) expect(call.sharedWorktreePath).toBe(call.cwd);
    expect(result.notes.join(" ")).not.toMatch(/WITHOUT isolation/);
  });

  it("two members writing the SAME file never overwrite each other — conflict is structured", async () => {
    repo = initRepo();
    const base = "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n";
    const runner = writingRunner([
      {
        match: /work-a/,
        files: [{ path: "shared.txt", content: base.replace("line4", "line4-A") }],
      },
      {
        match: /work-b/,
        files: [{ path: "shared.txt", content: base.replace("line4", "line4-B") }],
      },
    ]);
    const result = await runTeam(
      {
        objective: "g",
        merge_strategy: "concat",
        members: [
          { role: "worker", name: "a", objective: "work-a" },
          { role: "worker", name: "b", objective: "work-b" },
        ],
      },
      { runner, cwd: repo },
    );
    // Structured conflict — not a silent overwrite.
    expect(result.conflicts).toEqual([
      {
        file: "shared.txt",
        members: ["a", "b"],
        resolution: "conflict-markers",
      },
    ]);
    // The merged deliverable carries BOTH versions as conflict markers.
    expect(result.worktree).toBeDefined();
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const merged = execFileSync("git", ["show", `${result.worktree!.commitSha}:shared.txt`], { cwd: repo, env, encoding: "utf8" });
    expect(merged).toContain("line4-A");
    expect(merged).toContain("line4-B");
    expect(merged).toContain("<<<<<<<");
    // The per-file outcome is in the structured result too.
    const outcome = result.fileMerge?.outcomes.find((o) => o.path === "shared.txt");
    expect(outcome?.resolution).toBe("conflict-markers");
  });

  it("disjoint files and disjoint hunks merge cleanly into one deliverable", async () => {
    repo = initRepo();
    const base = "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n";
    const runner = writingRunner([
      {
        match: /work-a/,
        files: [
          { path: "a-new.txt", content: "from A\n" },
          { path: "shared.txt", content: base.replace("line1", "line1-A") },
        ],
      },
      {
        match: /work-b/,
        files: [
          { path: "b-new.txt", content: "from B\n" },
          { path: "shared.txt", content: base.replace("line8", "line8-B") },
        ],
      },
    ]);
    const result = await runTeam(
      {
        objective: "g",
        merge_strategy: "concat",
        members: [
          { role: "worker", name: "a", objective: "work-a" },
          { role: "worker", name: "b", objective: "work-b" },
        ],
      },
      { runner, cwd: repo },
    );
    expect(result.conflicts).toEqual([]);
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const show = (f: string) =>
      execFileSync("git", ["show", `${result.worktree!.commitSha}:${f}`], {
        cwd: repo,
        env,
        encoding: "utf8",
      });
    expect(show("a-new.txt")).toBe("from A\n");
    expect(show("b-new.txt")).toBe("from B\n");
    const shared = show("shared.txt");
    expect(shared).toContain("line1-A");
    expect(shared).toContain("line8-B");
    expect(shared).not.toContain("<<<<<<<");
    // Disjoint hunks in one file → auto-merged, not a conflict.
    expect(result.fileMerge?.outcomes.find((o) => o.path === "shared.txt")?.resolution).toBe("auto-merged");
    // The parent checkout was never touched.
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe(base);
    expect(existsSync(join(repo, "a-new.txt"))).toBe(false);
  });

  it("a member whose worktree isolation was created still finishes when another member fails", async () => {
    repo = initRepo();
    const runner = {
      calls: [] as SubagentRunSpec[],
      async run(spec: SubagentRunSpec): Promise<SubagentRunResult> {
        this.calls.push(spec);
        await new Promise((r) => setTimeout(r, 1));
        if (/work-b/.test(spec.objective)) throw new Error("member exploded");
        writeFileSync(join(spec.cwd, "a-new.txt"), "from A\n", "utf8");
        return { conclusion: "done", steps: 1, ok: true } as SubagentRunResult;
      },
    };
    const result = await runTeam(
      {
        objective: "g",
        merge_strategy: "concat",
        members: [
          { role: "worker", name: "a", objective: "work-a" },
          { role: "worker", name: "b", objective: "work-b" },
        ],
      },
      { runner, cwd: repo },
    );
    // One member failed — the team still completes with a merged deliverable
    // for the survivor (member failure never cancels the team).
    expect(result.members.find((m) => m.name === "b")?.ok).toBe(false);
    expect(result.members.find((m) => m.name === "a")?.ok).toBe(true);
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const merged = execFileSync("git", ["show", `${result.worktree!.commitSha}:a-new.txt`], { cwd: repo, env, encoding: "utf8" });
    expect(merged).toBe("from A\n");
  });

  it("isolation: none is an explicit opt-in that edits the parent checkout", async () => {
    repo = initRepo();
    const runner = writingRunner([
      {
        match: /work-a/,
        files: [{ path: "direct.txt", content: "in parent\n" }],
      },
    ]);
    const result = await runTeam(
      {
        objective: "g",
        merge_strategy: "concat",
        isolation: "none",
        members: [{ role: "worker", name: "a", objective: "work-a" }],
      },
      { runner, cwd: repo },
    );
    expect(runner.calls[0]!.cwd).toBe(repo);
    expect(existsSync(join(repo, "direct.txt"))).toBe(true);
    expect(result.notes.join(" ")).toMatch(/isolation explicitly disabled/);
  });

  it("a rename plus other edits merge as delete-old/add-new without misaligning later records", async () => {
    repo = initRepo();
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const git = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, env, stdio: ["ignore", "ignore", "ignore"] });
    writeFileSync(join(repo, "other.txt"), "original\n", "utf8");
    git(["add", "other.txt"]);
    git(["commit", "-q", "-m", "add other"]);
    const base = readFileSync(join(repo, "shared.txt"), "utf8");
    const runner = {
      async run(spec: SubagentRunSpec): Promise<SubagentRunResult> {
        renameSync(join(spec.cwd, "shared.txt"), join(spec.cwd, "renamed.txt"));
        writeFileSync(join(spec.cwd, "other.txt"), "edited by a\n", "utf8");
        return { conclusion: "done", steps: 1, ok: true } as SubagentRunResult;
      },
    };
    const result = await runTeam(
      {
        objective: "g",
        merge_strategy: "concat",
        members: [{ role: "worker", name: "a", objective: "rename and edit" }],
      },
      { runner, cwd: repo },
    );
    expect(result.conflicts).toEqual([]);
    const show = (f: string) => execFileSync("git", ["show", `${result.worktree!.commitSha}:${f}`], { cwd: repo, env, encoding: "utf8" });
    expect(show("renamed.txt")).toBe(base);
    expect(show("other.txt")).toBe("edited by a\n");
    expect(() => show("shared.txt")).toThrow();
    expect(result.fileMerge?.outcomes.find((o) => o.path === "renamed.txt")?.resolution).toBe("single-member");
    expect(result.fileMerge?.outcomes.find((o) => o.path === "shared.txt")?.resolution).toBe("single-member");
  });

  it("parses rename and copy records without losing following records", () => {
    const parsed = parseNameStatusZ(
      ["R100", "old.txt", "new.txt", "M", "other.txt", "C100", "src.txt", "dst.txt", "A", "last.txt", ""].join("\0"),
      "a",
      "sha1",
    );
    expect(parsed.get("old.txt")).toMatchObject({ action: "deleted", member: "a" });
    expect(parsed.get("new.txt")).toMatchObject({ action: "added", member: "a" });
    expect(parsed.get("other.txt")).toMatchObject({ action: "modified", member: "a" });
    // A copy leaves the source intact and adds the destination.
    expect(parsed.has("src.txt")).toBe(false);
    expect(parsed.get("dst.txt")).toMatchObject({ action: "added", member: "a" });
    expect(parsed.get("last.txt")).toMatchObject({ action: "added", member: "a" });
  });

  it("copies keep the source file as well as the destination", async () => {
    repo = initRepo();
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const runner = {
      async run(spec: SubagentRunSpec): Promise<SubagentRunResult> {
        copyFileSync(join(spec.cwd, "shared.txt"), join(spec.cwd, "copied.txt"));
        return { conclusion: "done", steps: 1, ok: true } as SubagentRunResult;
      },
    };
    const result = await runTeam(
      {
        objective: "g",
        merge_strategy: "concat",
        members: [{ role: "worker", name: "a", objective: "copy a file" }],
      },
      { runner, cwd: repo },
    );
    const show = (f: string) => execFileSync("git", ["show", `${result.worktree!.commitSha}:${f}`], { cwd: repo, env, encoding: "utf8" });
    expect(show("copied.txt")).toBe(show("shared.txt"));
  });

  it("a binary file edited differently by two members surfaces a binary conflict and keeps one copy", async () => {
    repo = initRepo();
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const binary = Buffer.from([0, 1, 2, 255, 0, 4, 5]);
    writeFileSync(join(repo, "blob.bin"), binary);
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: ["ignore", "ignore", "ignore"] });
    git(["add", "blob.bin"]);
    git(["commit", "-q", "-m", "add binary"]);
    const writeBytes = (spec: SubagentRunSpec, last: number) => {
      const bytes = Buffer.from(binary);
      bytes[bytes.length - 1] = last;
      writeFileSync(join(spec.cwd, "blob.bin"), bytes);
    };
    const runner = {
      async run(spec: SubagentRunSpec): Promise<SubagentRunResult> {
        writeBytes(spec, /work-a/.test(spec.objective) ? 10 : 20);
        return { conclusion: "done", steps: 1, ok: true } as SubagentRunResult;
      },
    };
    const result = await runTeam(
      {
        objective: "g",
        merge_strategy: "concat",
        members: [
          { role: "worker", name: "a", objective: "work-a" },
          { role: "worker", name: "b", objective: "work-b" },
        ],
      },
      { runner, cwd: repo },
    );
    expect(result.conflicts).toEqual([
      {
        file: "blob.bin",
        members: ["a", "b"],
        resolution: "conflict-binary",
      },
    ]);
    const merged = execFileSync("git", ["show", `${result.worktree!.commitSha}:blob.bin`], { cwd: repo, env });
    const expected = Buffer.from(binary);
    expected[expected.length - 1] = 10;
    expect(merged.equals(expected)).toBe(true);
  });

  it("team cleanup prunes leftover prunable worktrees left in the repo", async () => {
    repo = initRepo();
    const old = await createWorktree({ cwd: repo, label: "stale-leftover" });
    expect(old.ok).toBe(true);
    if (!old.ok) return;
    rmSync(old.worktree.path, { recursive: true, force: true });
    expect((await listLeftoverWorktrees(repo)).length).toBeGreaterThan(0);
    const runner = writingRunner([
      {
        match: /work-a/,
        files: [{ path: "a-new.txt", content: "from A\n" }],
      },
    ]);
    await runTeam(
      {
        objective: "g",
        merge_strategy: "concat",
        members: [{ role: "worker", name: "a", objective: "work-a" }],
      },
      { runner, cwd: repo },
    );
    expect(await listLeftoverWorktrees(repo)).toEqual([]);
  });
});
