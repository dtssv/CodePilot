import { homedir } from "node:os";
import { join } from "node:path";

export function getUserConfigPath(): string {
  const home = process.env.CODEPILOT_HOME?.trim() || homedir();
  return join(home, ".codepilot", "config.json");
}

const REPO_CONFIG_PATH = ".codepilot/config.json";

export function getRepoConfigPath(cwd: string): string {
  return join(cwd, REPO_CONFIG_PATH);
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
export const MANAGED_LOCK_KEYS = [
  "sandbox",
  "permissionMode",
  "provider",
  "mcpAllowedServers",
] as const;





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

