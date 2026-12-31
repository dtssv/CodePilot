// Pure-filesystem current-branch lookup: reading `.git/HEAD` (and worktree
// `.git` pointer files) avoids spawning a git process for every session start
// or environment snapshot.

import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

function branchInGitDir(gitDir: string): string | undefined {
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const ref = /^ref:\s*(.+)$/.exec(head)?.[1]?.trim();
    if (ref) return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
    // Detached HEAD: match `git rev-parse --abbrev-ref HEAD` ("HEAD").
    return /^[0-9a-f]{40,64}$/i.test(head) ? "HEAD" : undefined;
  } catch {
    return undefined;
  }
}

interface GitDirs {
  gitDir: string;
  commonDir: string;
}

/** Canonical absolute path so symlinked temp roots (e.g. /var -> /private/var)
 * compare equal to resolved workspace roots. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function gitDirsAt(dir: string): GitDirs | undefined {
  const dotGit = join(dir, ".git");
  try {
    const stat = statSync(dotGit);
    if (stat.isDirectory()) {
      const canonical = canonicalPath(dotGit);
      return { gitDir: canonical, commonDir: canonical };
    }
    if (stat.isFile()) {
      const line = readFileSync(dotGit, "utf8").split(/\r?\n/, 1)[0] ?? "";
      const match = /^gitdir:\s*(.+?)\s*$/i.exec(line);
      if (!match?.[1]) return undefined;
      const gitDir = canonicalPath(resolve(dir, match[1]));
      let commonDir = gitDir;
      try {
        const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
        if (common) commonDir = canonicalPath(resolve(gitDir, common));
      } catch {
        /* submodule/unshared gitdir */
      }
      return { gitDir, commonDir };
    }
  } catch {
    /* not here */
  }
  return undefined;
}

export interface GitWorkTreeInfo {
  root: string;
  gitDir: string;
  commonDir: string;
  /** cwd relative to root, posix separators ("" at root). */
  prefix: string;
  branch?: string | undefined;
}

/** Resolve a git working tree from `cwd` without spawning git. */
export function readGitWorkTree(cwd: string): GitWorkTreeInfo | undefined {
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    realCwd = resolve(cwd);
  }
  let dir = realCwd;
  for (;;) {
    const dirs = gitDirsAt(dir);
    if (dirs) {
      const branch = branchInGitDir(dirs.gitDir);
      const rel = relative(dir, realCwd);
      return {
        root: dir,
        gitDir: dirs.gitDir,
        commonDir: dirs.commonDir,
        prefix: rel.split(sep).join("/"),
        ...(branch !== undefined ? { branch } : {}),
      };
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Best-effort current branch for `cwd`; undefined outside a work tree. */
export function readGitBranchFromDir(cwd: string): string | undefined {
  return readGitWorkTree(cwd)?.branch;
}
