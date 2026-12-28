// Instruction-walk shadowing proofs: the ceiling must hold under symlinked
// cwd and inside linked git worktrees — otherwise instructions from unrelated
// enclosing directories leak into the prompt (or the project's own files are
// shadowed by wrong-path lookups).

import { describe, expect, it } from "vitest";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLayeredProjectMemory } from "@codepilot/memory/memory.js";

function removeTempTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch {
    /* clear read-only git object attributes and retry */
  }
  const clear = (p: string): void => {
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      try {
        chmodSync(p, 0o700);
      } catch {
        /* ignore */
      }
      let entries: string[] = [];
      try {
        entries = readdirSync(p);
      } catch {
        /* ignore */
      }
      for (const e of entries) clear(join(p, e));
    } else {
      try {
        chmodSync(p, 0o600);
      } catch {
        /* ignore */
      }
    }
  };
  clear(path);
  rmSync(path, { recursive: true, force: true });
}

function git(args: string[], cwd: string): void {
  execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "ignore"] });
}

describe("instruction walk shadowing", () => {
  it("symlinked cwd: ceiling holds at the real repo root, never climbs past it", async () => {
    const base = mkdtempSync(join(tmpdir(), "mem-link-"));
    const real = join(base, "realrepo");
    mkdirSync(real, { recursive: true });
    git(["init", "-q"], real);
    writeFileSync(join(real, "AGENTS.md"), "real-root-instructions", "utf-8");
    // Poison: an instruction file in the directory ABOVE the repo — must never load.
    writeFileSync(join(base, "AGENTS.md"), "poison-outside-repo", "utf-8");
    const link = join(base, "linkrepo");
    symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
    const subdir = join(link, "nested");
    mkdirSync(join(real, "nested"), { recursive: true });

    const out = await readLayeredProjectMemory(subdir);
    expect(out).toContain("real-root-instructions");
    expect(out).not.toContain("poison-outside-repo");
    removeTempTree(base);
  });

  it("linked worktree: walk stops at the worktree root, parent-dir instructions stay out", async () => {
    const base = mkdtempSync(join(tmpdir(), "mem-wt-"));
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });
    git(["init", "-q"], repo);
    git(["config", "user.email", "t@t"], repo);
    git(["config", "user.name", "t"], repo);
    writeFileSync(join(repo, "AGENTS.md"), "wt-root-instructions", "utf-8");
    writeFileSync(join(repo, "f.txt"), "x", "utf-8");
    git(["add", "."], repo);
    git(["commit", "-qm", "init"], repo);

    const wt = join(base, "wt");
    git(["worktree", "add", "-q", wt], repo);
    // Poison above the worktree — it is outside any repo and must be shadowed.
    writeFileSync(join(base, "AGENTS.md"), "poison-outside-worktree", "utf-8");
    const nested = join(wt, "deep");
    mkdirSync(nested, { recursive: true });

    const out = await readLayeredProjectMemory(nested);
    expect(out).toContain("wt-root-instructions");
    expect(out).not.toContain("poison-outside-worktree");
    removeTempTree(base);
  });
});
