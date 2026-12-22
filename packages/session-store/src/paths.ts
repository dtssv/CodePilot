import { existsSync, readdirSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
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

// ---------------------------------------------------------------------------
// Date-tiered layout
//
// Sessions accumulate forever, so the store is tiered by the creation date
// embedded in the id (`<iso>_<8hex>`): a session lives under
// `YYYY/MM/DD/` beneath the sessions root, with every sidecar of its family
// in the same directory. Sessions written before the tiering are flat files
// directly in the root and are never moved — resolution is "where the family
// exists": flat first (legacy content is never reinterpreted), then tiered;
// a not-yet-created session defaults to its tiered directory. Ids without an
// ISO date prefix (imports, test fixtures, caller-chosen ids) stay flat
// because no deterministic tier exists for them.
// ---------------------------------------------------------------------------

/** The `YYYY-MM-DD` parts a standard session id carries in its ISO prefix;
 * null for caller-chosen ids without one. */
export function sessionDateParts(id: string): { y: string; m: string; d: string } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T/.exec(id);
  return m ? { y: m[1]!, m: m[2]!, d: m[3]! } : null;
}

/** The tiered directory a session belongs in, or null when the id carries no
 * date. Does not consider what exists — see resolveSessionDir. */
export function tieredSessionDir(id: string, root: string = SESSIONS_DIR): string | null {
  const parts = sessionDateParts(id);
  return parts ? join(root, parts.y, parts.m, parts.d) : null;
}

/** The directory holding a session's file family: the flat legacy location
 * whenever a transcript (live or cold) exists there — legacy content is never
 * reinterpreted — otherwise the tiered default for parseable ids, else the
 * root. The tiered default is also correct for a session yet to be created. */
export function resolveSessionDir(id: string, root: string = SESSIONS_DIR): string {
  assertValidSessionId(id);
  if (existsSync(join(root, `${id}.jsonl`)) || existsSync(join(root, `${id}.jsonl.br`))) {
    return root;
  }
  return tieredSessionDir(id, root) ?? root;
}

/** Best-effort cleanup after a session's files are gone: remove the tiered
 * day/month/year chain when empty, so an opened-then-abandoned session (its
 * write-lease lock materializes the chain) leaves no trace. rmdir fails
 * harmlessly on non-empty dirs — a concurrent session created in the same
 * day-dir is never at risk. Never touches the root or anything above it. */
export function pruneEmptyTierDirs(id: string, root: string = SESSIONS_DIR): void {
  const tiered = tieredSessionDir(id, root);
  if (!tiered) return;
  let cur: string = tiered;
  for (let depth = 0; depth < 3; depth++) {
    if (cur === root || !cur.startsWith(root)) break;
    try {
      rmdirSync(cur);
    } catch {
      break; // non-empty or missing — stop climbing
    }
    cur = dirname(cur);
  }
}

/** One transcript file found by a directory scan, in either layout. */
export interface SessionFileEntry {
  id: string;
  /** File name within its directory (`<id>.jsonl` / `<id>.jsonl.br`). */
  name: string;
  /** Absolute path of the transcript file. */
  path: string;
  cold: boolean;
  /** True when the file lives in a `YYYY/MM/DD` tier rather than the root. */
  layered: boolean;
}

function entryFor(name: string, dir: string, layered: boolean): SessionFileEntry | undefined {
  const cold = name.endsWith(".jsonl.br");
  const live = !cold && name.endsWith(".jsonl");
  if (!cold && !live) return undefined;
  const id = name.slice(0, cold ? -".jsonl.br".length : -".jsonl".length);
  if (!id || !SESSION_ID_PATTERN.test(id) || /^\.+$/.test(id)) return undefined;
  return { id, name, path: join(dir, name), cold, layered };
}

const YEAR_DIR = /^\d{4}$/;
const MONTH_OR_DAY_DIR = /^\d{2}$/;

/** Enumerate transcript files in both layouts: flat legacy files in the root
 * plus tiered files under `YYYY/MM/DD`. Directory entries that do not match
 * the tier shape are ignored, so unrelated content in the root is safe. */
export function scanSessionsDirSync(root: string = SESSIONS_DIR): SessionFileEntry[] {
  const out: SessionFileEntry[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return out;
  }
  for (const name of names) {
    const flat = entryFor(name, root, false);
    if (flat) {
      out.push(flat);
      continue;
    }
    if (!YEAR_DIR.test(name)) continue;
    let months: string[];
    try {
      months = readdirSync(join(root, name));
    } catch {
      continue;
    }
    for (const month of months) {
      if (!MONTH_OR_DAY_DIR.test(month)) continue;
      let days: string[];
      try {
        days = readdirSync(join(root, name, month));
      } catch {
        continue;
      }
      for (const day of days) {
        if (!MONTH_OR_DAY_DIR.test(day)) continue;
        const dayDir = join(root, name, month, day);
        let files: string[];
        try {
          files = readdirSync(dayDir);
        } catch {
          continue;
        }
        for (const file of files) {
          const entry = entryFor(file, dayDir, true);
          if (entry) out.push(entry);
        }
      }
    }
  }
  // A transcript duplicated across both layouts (only possible through manual
  // file surgery) must resolve the same way resolveSessionDir does: flat wins.
  const seen = new Map<string, SessionFileEntry>();
  for (const entry of out) {
    const prev = seen.get(entry.id);
    if (!prev || (prev.layered && !entry.layered)) seen.set(entry.id, entry);
  }
  return [...seen.values()];
}

/** Async variant of scanSessionsDirSync for housekeeping sweeps. The scan is
 * a bounded readdir walk (no stat, no content reads), so the sync core is
 * cheap enough to share. */
export async function scanSessionsDir(root: string = SESSIONS_DIR): Promise<SessionFileEntry[]> {
  return scanSessionsDirSync(root);
}

export function sessionPath(id: string): string {
  return join(resolveSessionDir(id), `${id}.jsonl`);
}

/** Cold-storage path for a session whose plaintext JSONL has been compressed
 * (see sessionCompression.ts). A session is EITHER live (`.jsonl`, no
 * compressed sibling) OR cold (`.jsonl.br`, no `.jsonl`) — never both; the
 * compressed form uses brotli (built into node:zlib, no native dep). */
export function compressedSessionPath(id: string): string {
  return join(resolveSessionDir(id), `${id}.jsonl.br`);
}

/** Human-readable record of the turns compaction removed from the session
 * file. Append-only, so it holds every compacted turn, oldest first. */
export function historyArchivePath(id: string): string {
  return join(resolveSessionDir(id), `${id}.history.md`);
}

export function titleSidecarPath(id: string): string {
  return join(resolveSessionDir(id), `${id}.title`);
}

export function cwdSidecarPath(id: string): string {
  return join(resolveSessionDir(id), `${id}.cwd`);
}

export function stateSidecarPath(id: string): string {
  return join(resolveSessionDir(id), `${id}.state`);
}

/** Current branch leaf (`nodeId`), when the session has branched. */
export function leafSidecarPath(id: string): string {
  return join(resolveSessionDir(id), `${id}.leaf`);
}

/** Pending steers + follow-ups (`session-inbox.ts`). */
export function inboxSidecarPath(id: string): string {
  return join(resolveSessionDir(id), `${id}.inbox.json`);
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