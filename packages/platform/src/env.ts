// Environment provider — collects host, shell, git, and time information for
// the dynamic suffix of the system prompt. Tests pass a custom provider to
// avoid real `git` calls and make the suffix deterministic.

import { execFile } from "node:child_process";
import { normalize } from "node:path";
import { promisify } from "node:util";
import { hostname, release, userInfo } from "node:os";
import { readGitWorkTree } from "./gitBranch.js";

const execFileP = promisify(execFile);

export interface GitStatus {
  /** True if the cwd is inside a git working tree. */
  inRepo: boolean;
  /** Repo root (absolute). */
  root?: string;
  /** Current branch (or "HEAD" if detached). */
  branch?: string;
  /** Most recent commit subject (short). */
  lastCommit?: string;
  /** Most recent commit SHA (short). */
  lastCommitSha?: string;
}

export interface EnvironmentSnapshot {
  /** OS / kernel / arch tuple (e.g. "darwin 23.4.0 arm64"). */
  os: string;
  /** Lowercase platform name (process.platform: "darwin" | "linux" | "win32"). */
  platform: string;
  /** CPU architecture (process.arch: "arm64" | "x64" | ...). */
  arch: string;
  /** OS release / kernel version. */
  release: string;
  /** Hostname of the machine. */
  hostname: string;
  /** Current user (POSIX whoami). */
  user: string;
  /** Default shell executable (e.g. /bin/zsh). */
  shell: string;
  /** Node.js runtime version (e.g. "v20.10.0"). */
  node: string;
  /** Current working directory (absolute). */
  cwd: string;
  /** The workspace root: the git toplevel when in a repo, otherwise the cwd.
   * Surfaced so the model knows the project boundary without inferring it. */
  workspaceRoot?: string;
  /** ISO-8601 UTC timestamp of the snapshot, truncated to whole seconds
   * (e.g. `2026-11-17T05:19:44Z`). Fractional seconds are omitted so a
   * user-turn clock stays byte-stable across tool iterations. */
  now: string;
  /** IANA timezone identifier (e.g. "Asia/Shanghai"). */
  timezone: string;
  /** Git status for the cwd (undefined when not a git work tree). */
  git?: GitStatus;
  /** The host surface the agent is running in: "cli" | "tui" | "vscode" | "idea".
   * Lets the prompt tailor advice (e.g. "open the diff in the editor" only
   * makes sense in an IDE). Optional — set by the host. */
  hostSurface?: "cli" | "tui" | "vscode" | "idea";
}

export interface EnvironmentProvider {
  /** Build a snapshot. Should be cheap and side-effect free (read-only FS / git). */
  snapshot(cwd: string): Promise<EnvironmentSnapshot>;
}

/**
 * Wall clock for `<runtime>now:</runtime>`: ISO-8601 UTC truncated to whole
 * seconds. Milliseconds would change every provider request and bust implicit
 * prefix caches; day-only is too coarse for restart/log correlation.
 */
export function formatClockNow(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Default provider: queries `process` and shells out to `git` with a tight
 * timeout. Never throws — git failures degrade gracefully to "not a repo".
 */
export const defaultEnvironmentProvider: EnvironmentProvider = {
  async snapshot(cwd: string): Promise<EnvironmentSnapshot> {
    const git = await cachedGitStatus(cwd);
    return {
      os: `${process.platform} ${release()} ${process.arch}`,
      platform: process.platform,
      arch: process.arch,
      release: release(),
      hostname: hostname(),
      user: userInfo().username || "unknown",
      shell: shellSafe(),
      node: process.version,
      cwd,
      workspaceRoot: git?.root ?? cwd,
      now: formatClockNow(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      ...(git ? { git } : {}),
    };
  },
};

/** Per-cwd cache for the git probe: each snapshot otherwise spawns four
 * sequential git processes, which dominates session creation on hosts with
 * slow process creation (Windows + enterprise DLP scanning every spawn). The
 * cached facts (branch, last commit) drift slowly and the system prompt
 * already treats git as a snapshot-in-time — the volatile refresh path
 * deliberately never re-snapshots it — so a short TTL is semantics-preserving. */
const GIT_STATUS_TTL_MS = 5 * 60_000;
const gitStatusCache = new Map<string, { at: number; value: Promise<GitStatus | undefined> }>();

function cachedGitStatus(cwd: string): Promise<GitStatus | undefined> {
  const hit = gitStatusCache.get(cwd);
  if (hit && Date.now() - hit.at < GIT_STATUS_TTL_MS) return hit.value;
  const value = probeGitStatus(cwd).catch((): GitStatus | undefined => ({
    inRepo: false,
  }));
  gitStatusCache.set(cwd, { at: Date.now(), value });
  // Bound the map: sessions across many cwds must not accumulate entries forever.
  if (gitStatusCache.size > 64) {
    const oldest = gitStatusCache.keys().next().value;
    if (oldest !== undefined) gitStatusCache.delete(oldest);
  }
  return value;
}

async function probeGitStatus(cwd: string): Promise<GitStatus | undefined> {
  try {
    // Resolve root/branch entirely from the filesystem (`.git/HEAD` etc.).
    const tree = readGitWorkTree(cwd);
    if (!tree) return { inRepo: false };
    // One spawn left for commit identity; no `git status`: dirty paths are
    // never injected into the system prompt, so that walk would be wasted.
    const logR = await execFileP("git", ["log", "-1", "--pretty=%s%n%h"], {
      cwd,
      timeout: 2000,
    }).catch(() => undefined);
    const root = process.platform === "win32" ? normalize(tree.root) : tree.root;
    const branch = tree.branch ?? "HEAD";
    const logLines = (logR?.stdout ?? "").split("\n");
    const lastCommit = logLines[0]?.trim() || undefined;
    const lastCommitSha = logLines[1]?.trim() || undefined;
    return {
      inRepo: true,
      root,
      branch,
      ...(lastCommit !== undefined ? { lastCommit } : {}),
      ...(lastCommitSha !== undefined ? { lastCommitSha } : {}),
    };
  } catch {
    return { inRepo: false };
  }
}

function shellSafe(): string {
  const sh = process.env.SHELL;
  if (sh && sh.length > 0) return sh;
  if (process.platform === "win32") {
    return process.env.COMSPEC || "cmd.exe";
  }
  return "/bin/sh";
}
