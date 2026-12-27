// MCP OAuth token persistence: bundles live per-project under
// `~/.codepilot/projects/<hash>/mcp-tokens/<server>.json` with 0600
// permissions. Never log token values.

import { mkdir, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import { writeSensitiveFile } from "@codepilot/platform/sensitiveWrite.js";
import { decryptSecret, encryptSecret, isEncryptedSecret } from "@codepilot/trust/secretCrypto.js";

/** Tokens persisted for a server: the OAuth token response. */
export interface McpTokenBundle {
  accessToken: string;
  tokenType: string; // usually "Bearer"
  /** Unix epoch ms when the token expires. Undefined if the server didn't
   * return `expires_in` (treat as non-expiring until a 401 says otherwise). */
  expiresAt?: number | undefined;
  refreshToken?: string | undefined;
  /** Scopes that were granted. */
  scope?: string | undefined;
  /** Client the tokens were issued to (kept so a DCR client can refresh after
   * a restart — the config usually has no `oauthClientId`). Not secret. */
  clientId?: string | undefined;
  /** RFC 8707 resource the tokens are bound to; sent again on refresh. */
  resource?: string | undefined;
  /** Token endpoint used to obtain this grant; kept so refresh/revoke survive a restart. */
  tokenEndpoint?: string | undefined;
  /** Revocation endpoint from AS metadata, when the server advertised one. */
  revocationEndpoint?: string | undefined;
  /** Confidential-client secret issued by DCR or supplied in config. */
  clientSecret?: string | undefined;
  tokenEndpointAuthMethod?: "none" | "client_secret_post" | "client_secret_basic" | undefined;
  /** Authorization-server issuer this grant was obtained from. */
  issuer?: string | undefined;
}

/** Where tokens live: `~/.codepilot/projects/<hash>/mcp-tokens/<server>.json`. */
function tokenFilePath(cwd: string, serverName: string): string {
  // Sanitize the server name so it can't escape the directory.
  const safe = serverName.replace(/[^A-Za-z0-9_.-]/g, "_");
  return projectStatePath(cwd, "mcp-tokens", `${safe}.json`);
}

/** Load a persisted token bundle. Returns null if absent or unreadable. */
export async function loadTokenBundle(cwd: string, serverName: string): Promise<McpTokenBundle | null> {
  const path = tokenFilePath(cwd, serverName);
  try {
    const text = await readFile(path, "utf-8");
    const raw = JSON.parse(text) as McpTokenBundle & {
      enc?: string | undefined;
    };
    const parsed = typeof raw.enc === "string" && isEncryptedSecret(raw.enc) ? (JSON.parse(await decryptSecret(raw.enc)) as McpTokenBundle) : raw;
    if (!parsed || typeof parsed.accessToken !== "string") return null;
    if (!(typeof raw.enc === "string" && isEncryptedSecret(raw.enc))) {
      await writeSensitiveFile(path, JSON.stringify({ enc: await encryptSecret(JSON.stringify(parsed)) }));
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Persist a token bundle with 0600 permissions. Creates the directory if
 * needed. Best-effort: failures are swallowed (we'll just re-auth on the
 * next 401). */
export async function saveTokenBundle(cwd: string, serverName: string, bundle: McpTokenBundle): Promise<void> {
  const path = tokenFilePath(cwd, serverName);
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeSensitiveFile(path, JSON.stringify({ enc: await encryptSecret(JSON.stringify(bundle)) }));
  } catch {
    /* best-effort */
  }
}

/** Delete a persisted token bundle (e.g. on revocation or 401 with an
 * invalid_grant error indicating the refresh token is dead). Unlinks the file
 * rather than truncating it: an empty shell would still be a token path and
 * could be mistaken for a persisted plaintext/encrypted bundle. Best-effort
 * and idempotent — a missing file is already revoked. */
export async function clearTokenBundle(cwd: string, serverName: string): Promise<void> {
  const path = tokenFilePath(cwd, serverName);
  try {
    await unlink(path);
  } catch {
    /* best-effort: a missing file is already revoked */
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
