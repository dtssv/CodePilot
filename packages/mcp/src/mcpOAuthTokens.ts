// MCP OAuth token persistence: bundles live per-project under
// `~/.codepilot/projects/<hash>/mcp-tokens/<server>.json` with 0600
// permissions. Never log token values.

import { mkdir, readFile, writeFile, chmod, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { projectStatePath } from "@codepilot/paths/projectState.js";

/** Tokens persisted for a server. Mirrors the OAuth token response. */
export interface McpTokenBundle {
  accessToken: string;
  tokenType: string; // usually "Bearer"
 /** Unix epoch ms when the token expires. Undefined if the server didn't
 * return `expires_in` (treat as non-expiring until a 401 says otherwise). */
  expiresAt?: number;
  refreshToken?: string;
 /** Scopes that were granted. */
  scope?: string;
 /** Client the tokens were issued to (kept so a DCR client can refresh after
  * a restart — the config usually has no `oauthClientId`). Not secret. */
  clientId?: string;
 /** RFC 8707 resource the tokens are bound to; sent again on refresh. */
  resource?: string;
}

/** Where tokens live: `~/.codepilot/projects/<hash>/mcp-tokens/<server>.json`. */
function tokenFilePath(cwd: string, serverName: string): string {
  // Sanitize the server name so it can't escape the directory.
  const safe = serverName.replace(/[^A-Za-z0-9_.-]/g, "_");
  return projectStatePath(cwd, "mcp-tokens", `${safe}.json`);
}

/** Load a persisted token bundle. Returns null if absent or unreadable. */
export async function loadTokenBundle(
  cwd: string,
  serverName: string,
): Promise<McpTokenBundle | null> {
  const path = tokenFilePath(cwd, serverName);
  try {
    const text = await readFile(path, "utf-8");
    const parsed = JSON.parse(text) as McpTokenBundle;
    if (!parsed || typeof parsed.accessToken !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Persist a token bundle with 0600 permissions. Creates the directory if
 * needed. Best-effort: failures are swallowed (we'll just re-auth on the
 * next 401). */
export async function saveTokenBundle(
  cwd: string,
  serverName: string,
  bundle: McpTokenBundle,
): Promise<void> {
  const path = tokenFilePath(cwd, serverName);
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(bundle, null, 2), { mode: 0o600 });
 // chmod again in case the file already existed (writeFile respects the
 // existing mode for an existing file on some platforms).
    await chmod(path, 0o600);
  } catch {
 /* best-effort */
  }
}

/** Delete a persisted token bundle (e.g. on revocation or 401 with an
 * invalid_grant error indicating the refresh token is dead). */
export async function clearTokenBundle(
  cwd: string,
  serverName: string,
): Promise<void> {
  const path = tokenFilePath(cwd, serverName);
  try {
    await writeFile(path, "");
  } catch {
 /* ignore */
  }
}

/** Is a token bundle still usable (present and not expired)?
 * We treat tokens with no `expiresAt` as non-expiring. */
export function isTokenValid(bundle: McpTokenBundle | null): bundle is McpTokenBundle {
  if (!bundle) return false;
  if (bundle.expiresAt === undefined) return true;
 // Refresh proactively 60s before the hard expiry.
  return bundle.expiresAt > Date.now() + 60_000;
}

// ---------------------------------------------------------------------------
// Metadata fetching
// ---------------------------------------------------------------------------

/** Protected Resource Metadata (RFC 9728), the subset we use. */
