// Project trust: whether files that came with a project may steer the agent.
//
// A repository can ship config, hooks, MCP servers, skills and instruction
// files. None of them load until the user trusts the project. Everything that
// loads such a file, and everything that displays the state, asks
// `projectTrust`, so the two cannot disagree.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { writeSensitiveFileSync } from "@codepilot/platform/sensitiveWrite.js";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";

export type ProjectTrustPolicy = "always" | "never" | "ask";

export interface ProjectTrust {
  /** Project files may load. */
  trusted: boolean;
  /** Nobody has decided yet and asking the user could change the outcome. */
  undecided: boolean;
  /** The project carries files this decision is about. */
  resourcesPresent: boolean;
}

export interface ProjectTrustOptions {
  /** Directory that holds `.codepilot`. Defaults to CODEPILOT_HOME, then the user's home. */
  homeDir?: string | undefined;
  /** Answers for projects without a saved decision, ahead of env and user config. */
  policy?: ProjectTrustPolicy | undefined;
}

/** Files and directories that execute or instruct once loaded. Nested entries
 * are checked only when their parent directory exists in the directory listing. */
const GATED_ROOT_FILES = [".mcp.json", "AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "CLAUDE.local.md"] as const;
const GATED_NESTED: ReadonlyArray<readonly [string, readonly string[]]> = [
  [".codepilot", ["agents", "commands", "config.json", "hooks", "plugins", "prompts", "rules", "skills"]],
  [".agents", ["skills"]],
  [".claude", ["settings.json", "settings.local.json", "skills"]],
  [".opencode", ["skills"]],
];
const FOLD_NAMES = process.platform === "win32" || process.platform === "darwin";
const nameKey = (name: string): string => (FOLD_NAMES ? name.toLowerCase() : name);

function baseHome(homeDir?: string): string {
  return homeDir ?? (process.env.CODEPILOT_HOME?.trim() || homedir());
}

export function trustStorePath(homeDir?: string): string {
  return join(baseHome(homeDir), ".codepilot", "trust.json");
}

/** The path with symlinks and letter case resolved, as far as it exists. */
function canonical(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Saved decisions by canonical path. An unreadable store holds none, which
 * leaves every project untrusted rather than locking the user out. */
function readDecisions(homeDir?: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  // Folders confirmed in the terminal's start-up dialog by earlier versions.
  const folders = readJson(join(baseHome(homeDir), ".codepilot", "trusted-folders.json"));
  if (isRecord(folders) && Array.isArray(folders.folders)) {
    for (const entry of folders.folders) {
      if (isRecord(entry) && typeof entry.path === "string") out.set(canonical(entry.path), true);
    }
  }
  const saved = readJson(trustStorePath(homeDir));
  if (isRecord(saved)) {
    for (const [path, decision] of Object.entries(saved)) {
      if (typeof decision === "boolean") out.set(canonical(path), decision);
      else if (decision === null) out.delete(canonical(path));
    }
  }
  return out;
}

function writeDecisions(decisions: ReadonlyMap<string, boolean | null>, homeDir?: string): void {
  const path = trustStorePath(homeDir);
  mkdirSync(dirname(path), { recursive: true });
  writeSensitiveFileSync(path, `${JSON.stringify(Object.fromEntries(decisions), null, 2)}\n`);
}

/** `dir` and its ancestors, nearest first. */
function* upward(dir: string): Generator<string> {
  for (let cur = dir; ; cur = dirname(cur)) {
    yield cur;
    if (dirname(cur) === cur) return;
  }
}

/** Canonical paths of the two broad roots (trust home and user home). */
function broadHomes(homeDir?: string): ReadonlySet<string> {
  const base = canonical(baseHome(homeDir));
  const user = canonical(homedir());
  return base === user ? new Set([base]) : new Set([base, user]);
}

function isBroadCanonical(target: string, homes: ReadonlySet<string>): boolean {
  return homes.has(target) || target === parse(target).root;
}

/** The home directory and the filesystem root hold unrelated projects, so
 * trusting one of them says nothing about what is below. */
export function isBroadFolder(dir: string, homeDir?: string): boolean {
  return isBroadCanonical(canonical(dir), broadHomes(homeDir));
}

function gitRoot(dir: string): string | undefined {
  for (const cur of upward(dir)) if (existsSync(join(cur, ".git"))) return cur;
  return undefined;
}

/**
 * The main checkout of a linked git worktree. A `.git` file is part of the
 * directory it sits in and can claim anything, so the claim counts only when
 * the main repository's own records point back to this worktree.
 */
function mainCheckout(worktree: string): string | undefined {
  try {
    const link = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(worktree, ".git"), "utf-8"))?.[1];
    if (!link) return undefined;
    const admin = canonical(resolve(worktree, link.trim()));
    const worktrees = dirname(admin);
    if (basename(worktrees) !== "worktrees") return undefined;
    const back = readFileSync(join(admin, "gitdir"), "utf-8").trim();
    if (canonical(resolve(admin, back)) !== canonical(join(worktree, ".git"))) return undefined;
    const common = dirname(worktrees);
    return basename(common) === ".git" ? dirname(common) : common;
  } catch {
    return undefined;
  }
}

function savedDecision(dir: string, homeDir: string | undefined, homes: ReadonlySet<string>): boolean | undefined {
  const decisions = readDecisions(homeDir);
  const nearest = (start: string): boolean | undefined => {
    for (const cur of upward(start)) {
      const decision = decisions.get(cur);
      if (decision === undefined) continue;
      if (decision && cur !== start && isBroadCanonical(cur, homes)) continue;
      return decision;
    }
    return undefined;
  };
  const own = nearest(dir);
  if (own !== undefined) return own;
  const root = gitRoot(dir);
  const main = root === undefined ? undefined : mainCheckout(root);
  return main === undefined ? undefined : nearest(main);
}

function asPolicy(value: unknown): ProjectTrustPolicy | undefined {
  return value === "always" || value === "never" || value === "ask" ? value : undefined;
}

/** The user's own setting. A project must not be able to answer for itself, so
 * no project file is consulted. */
function configuredPolicy(homeDir?: string): ProjectTrustPolicy {
  const fromEnv = asPolicy(process.env.CODEPILOT_PROJECT_TRUST?.trim());
  if (fromEnv) return fromEnv;
  const config = readJson(join(baseHome(homeDir), ".codepilot", "config.json"));
  return (isRecord(config) ? asPolicy(config.defaultProjectTrust) : undefined) ?? "ask";
}

function directoryNames(dir: string): Set<string> | undefined {
  try {
    const names = readdirSync(dir);
    return new Set(FOLD_NAMES ? names.map((name) => name.toLowerCase()) : names);
  } catch {
    return undefined;
  }
}

function hasTrustRequiringResourcesCanonical(start: string, homes: ReadonlySet<string>): boolean {
  const root = gitRoot(start) ?? start;
  for (const dir of upward(start)) {
    const names = directoryNames(dir);
    if (names) {
      if (GATED_ROOT_FILES.some((rel) => names.has(nameKey(rel)))) return true;
      // Dot directories in the home directory are the user's own settings.
      if (!isBroadCanonical(dir, homes)) {
        for (const [parent, children] of GATED_NESTED) {
          if (!names.has(nameKey(parent))) continue;
          const nested = directoryNames(join(dir, parent));
          if (nested && children.some((child) => nested.has(nameKey(child)))) return true;
        }
      }
    }
    if (dir === root) break;
  }
  return false;
}

/** True when a file the trust decision is about exists between `cwd` and the
 * repository root. */
export function hasTrustRequiringResources(cwd: string, homeDir?: string): boolean {
  const start = canonical(cwd);
  return hasTrustRequiringResourcesCanonical(start, broadHomes(homeDir));
}

/** Whether files belonging to the project at `cwd` may load. Reads the store
 * every time, so a decision applies to the next load without a restart. */
export function projectTrust(cwd: string, opts: ProjectTrustOptions = {}): ProjectTrust {
  const start = canonical(cwd);
  const homes = broadHomes(opts.homeDir);
  const saved = savedDecision(start, opts.homeDir, homes);
  const policy = saved === undefined ? (opts.policy ?? configuredPolicy(opts.homeDir)) : undefined;
  const resourcesPresent = hasTrustRequiringResourcesCanonical(start, homes);
  return {
    trusted: saved ?? policy === "always",
    undecided: saved === undefined && policy === "ask" && resourcesPresent,
    resourcesPresent,
  };
}

/**
 * Records the user's decision for the project at `cwd`. It covers the whole
 * repository, because instruction files above `cwd` load with it. Earlier
 * decisions between `cwd` and the repository root are replaced.
 */
export function setProjectTrust(cwd: string, trusted: boolean, homeDir?: string): void {
  const start = canonical(cwd);
  const root = gitRoot(start) ?? start;
  const target = isBroadFolder(root, homeDir) ? start : root;
  const decisions = new Map<string, boolean | null>(readDecisions(homeDir));
  for (const dir of upward(start)) {
    if (dir === target) break;
    if (decisions.has(dir)) decisions.set(dir, null);
  }
  decisions.set(target, trusted);
  writeDecisions(decisions, homeDir);
}
