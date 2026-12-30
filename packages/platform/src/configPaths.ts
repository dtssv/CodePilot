import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { projectHash } from "./projectState.js";

/** Canonical map/set key for a path, folding case where the filesystem does. */
export function pathKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Whether two paths name the same file, ignoring case where the system does. */
export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

export function getUserConfigPath(): string {
  const override = process.env.CODEPILOT_HOME?.trim();
  // Vitest sets VITEST. Config reads and writes must stay inside the temp
  // home prepared by the suite setup, never the developer's real directory.
  if (process.env.VITEST) {
    if (!override) {
      throw new Error("tests must set CODEPILOT_HOME to a temporary directory");
    }
    const realHome = process.env.CODEPILOT_REAL_HOME?.trim();
    if (realHome && samePath(override, realHome)) {
      throw new Error("tests must not use the real user directory for config");
    }
  }
  const home = override || homedir();
  return join(home, ".codepilot", "config.json");
}

const REPO_CONFIG_PATH = ".codepilot/config.json";

export function getRepoConfigPath(cwd: string): string {
  return join(cwd, REPO_CONFIG_PATH);
}

/** What the user approved for one project. It lives with the user's own files:
 * an approval must hold whether or not the project's files are trusted, and it
 * must not travel with the code. */
export function getLocalConfigPath(cwd: string, homeDir?: string): string {
  const base = homeDir ? join(homeDir, ".codepilot") : dirname(getUserConfigPath());
  return join(base, "projects", projectHash(cwd), "config.json");
}

/**
 * Enterprise/MDM managed config path (macOS /Library/Application Support/CodePilot,
 * Linux /etc/codepilot, Windows %ProgramData%\CodePilot). Soft admin default for
 * most keys; ENFORCED for policy LOCK-KEYS ({@link MANAGED_LOCK_KEYS}).
 */
export function getManagedConfigPath(): string {
  const override = process.env.CODEPILOT_MANAGED_CONFIG;
  if (override) return override;
  switch (process.platform) {
    case "darwin":
      return "/Library/Application Support/CodePilot/managed.json";
    case "win32":
      return join(process.env.PROGRAMDATA ?? "C:\\ProgramData", "CodePilot", "managed.json");
    default:
      return "/etc/codepilot/managed.json";
  }
}

/**
 * Policy-critical config keys the managed (enterprise/MDM) layer ENFORCES:
 * no later layer (user/repo/env/caller/profile/patch) may override them.
 * - `sandbox`, `permissionMode`, `provider`, `mcpAllowedServers`.
 */
export const MANAGED_LOCK_KEYS = ["sandbox", "permissionMode", "provider", "mcpAllowedServers"] as const;

/** Managed hooks are policy: lower layers may add hooks, but patch/profile
 * composition must not remove or reorder them behind user hooks. */

/**
 * Enforce non-weakening semantics for managed `permissions`: lower layers may
 * add rules or tighten workspace boundaries, but may never drop managed
 * `deny`/`ask` rules or relax `workspaceBoundary` / `workspaceBoundaryRead` /
 * `network` (a managed `"ask"` cannot be turned back into `"full"`).
 */

// ---------------------------------------------------------------------------
// Environment variable interpolation
// ---------------------------------------------------------------------------
