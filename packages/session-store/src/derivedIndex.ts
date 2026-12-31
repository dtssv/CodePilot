// SQLite-backed session metadata index.
// Derived index over the JSONL source of truth: list/search in O(#sessions).
// Cross-process safe (WAL + busy_timeout); fail-soft (errors → null → full
// scan). Metadata-only search.

import { join } from "node:path";
import { getSessionsDir } from "./paths.js";
import { type SessionIndex, SqliteSessionIndex } from "./sessionIndex.js";
import { loadSqlite, type SqliteDriverName } from "./sqlite/driver.js";

export type { RichSessionSummary, SessionIndex, SessionListPage, SessionSearchPage } from "./sessionIndex.js";
export type { SqliteDriverName } from "./sqlite/driver.js";

const SCHEMA_VERSION = 9;

export function openSessionIndex(dir?: string, driver?: SqliteDriverName, opts?: { reconcileMinIntervalMs?: number | undefined }): SessionIndex | null {
  const sessionsDir = dir ?? getSessionsDir();
  const reconcileMinIntervalMs = opts?.reconcileMinIntervalMs ?? 0;
  try {
    const DatabaseCtor = loadSqlite(driver);
    if (!DatabaseCtor) return null;
    const db = new DatabaseCtor(join(sessionsDir, "index.db"));
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 3000");
    const version = (db.pragma("user_version", { simple: true }) as number) ?? 0;
    if (version !== SCHEMA_VERSION) {
      // Derived index — safe to drop and rebuild on a schema change.
      db.exec(`DROP TABLE IF EXISTS sessions`);
      try {
        db.exec(`DROP TABLE IF EXISTS sessions_fts`);
      } catch {
        /* fts may be absent */
      }
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id            TEXT PRIMARY KEY,
        title         TEXT NOT NULL DEFAULT '(untitled)',
        cwd           TEXT NOT NULL DEFAULT '(unknown)',
        mode          TEXT,
        model         TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        first_user    TEXT,
        pinned        INTEGER NOT NULL DEFAULT 0,
        archived      INTEGER NOT NULL DEFAULT 0,
        parent_id     TEXT,
        updated_at    INTEGER NOT NULL,
        mtime_ms      INTEGER NOT NULL,
        size_bytes    INTEGER NOT NULL,
        parsed_bytes  INTEGER NOT NULL DEFAULT 0,
        prefix_sha    TEXT NOT NULL DEFAULT '',
        body          TEXT,
        last_status   TEXT,
        goal_id       TEXT,
        goal_status   TEXT
      );
      CREATE INDEX IF NOT EXISTS sessions_updated_idx ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS sessions_cwd_idx ON sessions(cwd);
      CREATE INDEX IF NOT EXISTS sessions_status_idx ON sessions(last_status);
      CREATE INDEX IF NOT EXISTS sessions_goal_status_idx ON sessions(goal_status);
    `);
    // FTS5 trigram — required for CJK substring search. Fail-soft when the
    // build lacks fts5 or trigram (metadata search still works).
    let ftsEnabled = false;
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
          id UNINDEXED,
          body,
          tokenize = 'trigram'
        );
      `);
      ftsEnabled = true;
    } catch {
      ftsEnabled = false;
    }
    return new SqliteSessionIndex(db, sessionsDir, ftsEnabled, reconcileMinIntervalMs);
  } catch (err) {
    // Fail-soft is the contract, but silence made a desktop-daemon regression
    // invisible for weeks: the index never opened and every list degenerated
    // to a full scan. One stderr line per process is the only surface this
    // failure has — it is not noise.
    try {
      process.stderr.write(`[session-index] open failed: ${err instanceof Error ? err.message : String(err)}\n`);
    } catch {
      /* stderr itself unavailable */
    }
    return null;
  }
}

/** Shared-process cache of the index handle — one better-sqlite3 connection
 * per host process. `undefined` = not yet opened; `null` = unavailable, callers
 * use the full-scan path. */
let cachedIndex: SessionIndex | null | undefined;

function sessionIndexEnabled(): boolean {
  // Opt-out escape hatch: CODEPILOT_SESSION_INDEX=off forces the full-scan path
  // (useful if a platform can't load the native addon).
  return process.env.CODEPILOT_SESSION_INDEX !== "off";
}

/** Shared session index handle (null when unavailable / opted out). */
export function getSessionIndex(): SessionIndex | null {
  if (cachedIndex !== undefined) return cachedIndex;
  if (!sessionIndexEnabled()) {
    cachedIndex = null;
    return null;
  }
  try {
    // openSessionIndex loads better-sqlite3 behind its own createRequire and
    // returns null on any engine failure, so importing this module is cheap and
    // safe even when the native addon is missing.
    cachedIndex = openSessionIndex(undefined, undefined, { reconcileMinIntervalMs: 5_000 });
  } catch {
    cachedIndex = null;
  }
  return cachedIndex;
}

/** Mark the shared index stale after a local session mutation so the next list
 * or search reconciles immediately instead of waiting out the throttle. */
export function invalidateSessionIndex(): void {
  cachedIndex?.invalidate();
}

/** Test/shutdown hook: drop the cached index handle (closes the DB). */
export function resetSessionIndex(): void {
  try {
    cachedIndex?.close();
  } catch {
    /* ignore */
  }
  cachedIndex = undefined;
}
