/**
 * Path-completion handlers and their walkers. Split from handlers/workspace.ts.
 */

import { readdir, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { discoverSkills } from "@codepilot/core";
import { assertCwdInGrantScope, assertInitialized, type ServerContext } from "../context.js";
import { type CompletionCandidate, type CompletionKind, type WorkspaceCompleteParams, type WorkspaceCompleteResult } from "../wireTypes.js";
import { execFileAsync, liveSessionForCwd } from "./workspaceShared.js";

const COMPLETION_IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  ".codepilot",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".venv",
  "venv",
  "__pycache__",
  "coverage",
  ".idea",
  ".gradle",
]);

/** Split `@file:` query into a directory prefix (browse scope) and basename filter.
 * Empty query or a trailing `/` → scoped child listing; bare fragment → fuzzy walk. */
export function splitCompletionPathQuery(query: string): {
  dirPrefix: string;
  base: string;
  scoped: boolean;
} {
  const norm = query.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm || norm === "/") return { dirPrefix: "", base: "", scoped: true };
  const slash = norm.lastIndexOf("/");
  if (slash < 0) return { dirPrefix: "", base: norm, scoped: false };
  return {
    dirPrefix: norm.slice(0, slash + 1),
    base: norm.slice(slash + 1),
    scoped: true,
  };
}

function pathUnderCwd(cwd: string, abs: string): boolean {
  const rel = relative(cwd, abs);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Resolve directory-ness from a Dirent; only symlinks need a following stat. */
async function entryIsDirectory(parent: string, entry: Dirent): Promise<boolean | null> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await stat(join(parent, entry.name))).isDirectory();
  } catch {
    return null;
  }
}

/** Immediate children of `cwd/dirPrefix`, filtered by basename, dirs first. */
async function listScopedCompletionChildren(
  cwd: string,
  dirPrefix: string,
  baseFilter: string,
  opts: {
    wantFile: boolean;
    wantDir: boolean /** When browsing @file, still emit dirs for drill-in. */;
    includeDirsForBrowse: boolean;
  },
  max: number,
): Promise<{ hits: CompletionCandidate[]; truncated: boolean }> {
  const target = dirPrefix ? resolve(cwd, dirPrefix) : cwd;
  if (!pathUnderCwd(cwd, target)) return { hits: [], truncated: false };
  let entries: Dirent[];
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch {
    return { hits: [], truncated: false };
  }
  const bl = baseFilter.toLowerCase();
  const rows: Array<{ rel: string; dir: boolean; name: string }> = [];
  for (const entry of entries) {
    const name = entry.name;
    if (COMPLETION_IGNORE_DIRS.has(name)) continue;
    if (name.startsWith(".") && !bl.startsWith(".")) continue;
    if (bl && !name.toLowerCase().includes(bl)) continue;
    const isDir = await entryIsDirectory(target, entry);
    if (isDir === null) continue;
    if (isDir) {
      if (!opts.wantDir && !opts.includeDirsForBrowse) continue;
    } else if (!opts.wantFile) {
      continue;
    }
    const rel = relative(cwd, join(target, name)).replace(/\\/g, "/");
    rows.push({ rel, dir: isDir, name });
  }
  rows.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const truncated = rows.length > max;
  const hits = rows.slice(0, max).map((r) => {
    if (r.dir) {
      const value = r.rel.endsWith("/") ? r.rel : `${r.rel}/`;
      return {
        kind: "dir" as const,
        value,
        label: value,
        detail: "directory",
      };
    }
    return { kind: "file" as const, value: r.rel, label: r.rel };
  });
  return { hits, truncated };
}

/** Fuzzy path walk when the user typed a bare fragment (no `/`). */
async function fuzzyCompletionWalk(
  cwd: string,
  ql: string,
  opts: { wantFile: boolean; wantDir: boolean; includeDirsForBrowse: boolean },
  max: number,
): Promise<{ hits: CompletionCandidate[]; truncated: boolean }> {
  const hits: Array<{ rel: string; dir: boolean; score: number }> = [];
  let visited = 0;
  let more = false;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (visited > 4000 || depth > 8) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (COMPLETION_IGNORE_DIRS.has(name)) continue;
      if (name.startsWith(".") && !ql.startsWith(".")) continue;
      visited++;
      const abs = join(dir, name);
      const isDir = await entryIsDirectory(dir, entry);
      if (isDir === null) continue;
      const rel = relative(cwd, abs).replace(/\\/g, "/");
      const rell = rel.toLowerCase();
      const allowDir = isDir && (opts.wantDir || opts.includeDirsForBrowse);
      const allowFile = !isDir && opts.wantFile;
      if (allowDir || allowFile) {
        if (!ql || rell.includes(ql) || name.toLowerCase().includes(ql)) {
          const base = name.toLowerCase();
          const score = (base === ql ? 0 : base.startsWith(ql) ? 1 : base.includes(ql) ? 2 : 3) * 100 + rel.split(/[/\\]/).length;
          hits.push({ rel, dir: isDir, score });
        }
      }
      if (isDir) await walk(abs, depth + 1);
      if (hits.length > max * 8) {
        more = true;
        return;
      }
    }
  };
  await walk(cwd, 0);
  hits.sort((a, b) => a.score - b.score || a.rel.length - b.rel.length);
  more = more || hits.length > max;
  const slice = hits.slice(0, max).map((h) => {
    if (h.dir) {
      const value = h.rel.endsWith("/") ? h.rel : `${h.rel}/`;
      return { kind: "dir" as const, value, label: value, detail: "directory" };
    }
    return { kind: "file" as const, value: h.rel, label: h.rel };
  });
  return { hits: slice, truncated: more };
}

/** Unified `@`-mention completion: server ranks candidates across kinds
 * (file/dir/mcp/git/skill); the inserted `value` is a token the agent
 * resolves at prompt time (server does not inline content). */
export async function handleWorkspaceComplete(ctx: ServerContext, params: WorkspaceCompleteParams): Promise<WorkspaceCompleteResult> {
  assertInitialized(ctx);
  assertCwdInGrantScope(ctx, params.cwd);
  const cwd = params.cwd?.trim() ? resolve(params.cwd) : resolve(ctx.defaultCwd);
  const query = (params.query ?? "").trim();
  const ql = query.toLowerCase();
  // Small default: completeness comes from path-scoped browse + typing, not a long dump.
  const max = Math.min(Math.max(params.maxResults ?? 40, 1), 100);
  const kinds = new Set<CompletionKind>(params.kinds ?? ["file", "dir", "mcp", "git", "skill"]);
  const out: CompletionCandidate[] = [];
  let truncated = false;

  // --- files + dirs: path-scoped child listing when empty or `dir/…`; else fuzzy.
  if (kinds.has("file") || kinds.has("dir")) {
    const wantFile = kinds.has("file");
    const wantDir = kinds.has("dir");
    // @file: still returns directories so the menu can drill in with keepOpen.
    const includeDirsForBrowse = wantFile;
    const { dirPrefix, base, scoped } = splitCompletionPathQuery(query);
    const fileHits = scoped
      ? await listScopedCompletionChildren(cwd, dirPrefix, base, { wantFile, wantDir, includeDirsForBrowse }, max)
      : await fuzzyCompletionWalk(cwd, ql, { wantFile, wantDir, includeDirsForBrowse }, max);
    out.push(...fileHits.hits);
    truncated = truncated || fileHits.truncated;
  }

  // --- MCP resources from a live session's manager (if any).
  if (kinds.has("mcp")) {
    try {
      const session = liveSessionForCwd(ctx, cwd);
      const mcp = session?.introspection.getMcpManager?.() ?? null;
      const resources = mcp ? mcp.listAllResources() : [];
      for (const r of resources) {
        const ref = `@mcp:${r.server}/${r.uri.replace(/^[a-z]+:\/\//i, "")}`;
        const label = r.name ?? r.uri;
        if (!ql || ref.toLowerCase().includes(ql) || label.toLowerCase().includes(ql)) {
          out.push({
            kind: "mcp",
            value: ref,
            label,
            detail: `[mcp:${r.server}]`,
          });
        }
      }
    } catch {
      /* MCP optional */
    }
  }

  // --- git: changed files (so `@git:path` or `@path` of a dirty file is easy).
  if (kinds.has("git")) {
    try {
      const { stdout } = await execFileAsync("git", ["-C", cwd, "status", "--porcelain=v1", "-uall"]);
      for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
        const p = line.slice(3);
        if (!ql || p.toLowerCase().includes(ql)) {
          out.push({
            kind: "git",
            value: p,
            label: p,
            detail: `git ${line.slice(0, 2).trim() || "·"}`,
          });
        }
      }
    } catch {
      /* not a repo */
    }
  }

  // --- skills (so a user can reference a skill by name).
  if (kinds.has("skill")) {
    try {
      const skills = await discoverSkills(cwd);
      for (const s of skills) {
        if (!ql || s.name.toLowerCase().includes(ql)) {
          out.push({
            kind: "skill",
            value: s.name,
            label: s.name,
            detail: s.description?.slice(0, 80),
          });
        }
      }
    } catch {
      /* skills optional */
    }
  }

  if (out.length > max) truncated = true;
  return { candidates: out.slice(0, max), truncated };
}
