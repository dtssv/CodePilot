import { join } from "node:path";
import { homedir } from "node:os";

/** Home override honoured across the codebase (projectTrust, publishables):
 * tests and embedded hosts redirect every per-user artifact with one variable
 * instead of depending on OS-level HOME resolution order. */
function codepilotHome(): string {
  return process.env.CODEPILOT_HOME?.trim() || homedir();
}

export const SESSIONS_DIR = join(codepilotHome(), ".codepilot", "sessions");

/** Session ids become file names under SESSIONS_DIR — keep them free of path
 * separators and traversal. Matches generateSessionId (`<iso>_<8hex>`). */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function assertValidSessionId(id: string): void {
  // "." / ".." pass the character pattern but are never legitimate ids.
  if (!SESSION_ID_PATTERN.test(id) || /^\.+$/.test(id)) {
    throw new Error(`Invalid session id: ${JSON.stringify(id.slice(0, 80))}`);
  }
}

/** Resolved at call time — useful for tests that change HOME. */
export function getSessionsDir(): string {
  return join(codepilotHome(), ".codepilot", "sessions");
}

export function sessionPath(id: string): string {
  assertValidSessionId(id);
  return join(SESSIONS_DIR, `${id}.jsonl`);
}

/** Cold-storage path for a session whose plaintext JSONL has been compressed
 * (see sessionCompression.ts). A session is EITHER live (`.jsonl`, no
 * compressed sibling) OR cold (`.jsonl.br`, no `.jsonl`) — never both; the
 * compressed form uses brotli (built into node:zlib, no native dep). */
export function compressedSessionPath(id: string): string {
  assertValidSessionId(id);
  return join(SESSIONS_DIR, `${id}.jsonl.br`);
}

/** Human-readable record of the turns compaction removed from the session
 * file. Append-only, so it holds every compacted turn, oldest first. */
export function historyArchivePath(id: string): string {
  assertValidSessionId(id);
  return join(SESSIONS_DIR, `${id}.history.md`);
}

export function titleSidecarPath(id: string): string {
  assertValidSessionId(id);
  return join(SESSIONS_DIR, `${id}.title`);
}

export function cwdSidecarPath(id: string): string {
  assertValidSessionId(id);
  return join(SESSIONS_DIR, `${id}.cwd`);
}

export function stateSidecarPath(id: string): string {
  assertValidSessionId(id);
  return join(SESSIONS_DIR, `${id}.state`);
}

/** Current branch leaf (`nodeId`), when the session has branched. */
export function leafSidecarPath(id: string): string {
  assertValidSessionId(id);
  return join(SESSIONS_DIR, `${id}.leaf`);
}

/** Pending steers + follow-ups (`session-inbox.ts`). */
export function inboxSidecarPath(id: string): string {
  assertValidSessionId(id);
  return join(SESSIONS_DIR, `${id}.inbox.json`);
}

/** Normalize cwd for comparison (strip trailing slashes). */
export function normalizeCwd(cwd: string): string {
  const t = cwd.trim();
  if (!t || t === "/") return t || "/";
  return t.replace(/\/+$/, "");
}

export function sameCwd(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b || a === "(unknown)" || b === "(unknown)") return false;
  return normalizeCwd(a) === normalizeCwd(b);
}