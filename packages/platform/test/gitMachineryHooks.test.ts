// Host-side git machinery must not execute repo-configured hooks: snapshot
// commits and worktree operations are runtime implementation details, and a
// repo carrying core.hooksPath would otherwise run repo-controlled code at
// host privilege with no user invocation. Counterfactual established during
// development: the same probe without the protection fires the hook.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createWorktree } from "@codepilot/platform/worktree.js";
import { removeTempTree } from "./tempTree.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function repoWithHooks(dir: string, marker: string): void {
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  writeFileSync(join(dir, "f.txt"), "x");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  mkdirSync(join(dir, ".hooks"));
  // Git runs hooks through its POSIX shell on every platform; forward slashes
  // and quoting keep the Windows drive path intact there.
  const hookMarker = `"${marker.replace(/\\/g, "/")}"`;
  writeFileSync(join(dir, ".hooks", "post-checkout"), `#!/bin/sh\necho fired >> ${hookMarker}\n`);
  chmodSync(join(dir, ".hooks", "post-checkout"), 0o755);
  execFileSync("git", ["config", "core.hooksPath", ".hooks"], { cwd: dir });
}

describe("host-side git machinery hook suppression", () => {
  it("createWorktree does not execute repo-configured hooks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-gmh-"));
    cleanups.push(() => removeTempTree(dir));
    const marker = join(dir, "hook-fired");
    repoWithHooks(dir, marker);
    await createWorktree({ cwd: dir, label: "probe" });
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  it("counterfactual control: the repo's hooks DO fire on a direct git checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-gmh-cf-"));
    cleanups.push(() => removeTempTree(dir));
    const marker = join(dir, "hook-fired");
    repoWithHooks(dir, marker);
    // Same operation shape, but through an unprotected plain git invocation —
    // proves the harness hooks are live and the suppression above is causal.
    execFileSync("git", ["checkout", "-b", "control"], { cwd: dir });
    expect(existsSync(marker)).toBe(true);
  }, 20_000);
});
