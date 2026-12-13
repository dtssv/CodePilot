import type { SessionSummary } from "@codepilot/contracts/session.js";
// SQLite-backed session metadata index.
// Derived index over the JSONL source of truth: list/search in O(#sessions).
// Cross-process safe (WAL + busy_timeout); fail-soft (errors → null → full
// scan). Metadata-only search.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import { forkChainStampSync, forkParentIdSync, loadSessionEventsSync } from "./forkChain.js";
import { getSessionsDir, sameCwd } from "./paths.js";



function readSidecar(dir: string, id: string, ext: string): string | null {
  try {
    const v = readFileSync(join(dir, `${id}${ext}`), "utf-8").trim();
    return v || null;
  } catch {
    return null;
  }
}

const SCHEMA_VERSION = 5;

interface IndexRow {
  id: string;
  title: string;
  cwd: string;
  mode: string | null;
  model: string | null;
  message_count: number;
  first_user: string | null;
  pinned: number;
  archived: number;
  parent_id: string | null;
  updated_at: number;
  mtime_ms: number;
  size_bytes: number;
  /** The last `status` value in the JSONL: "running"/"waiting_permission"
   * mark a session whose owning process never wrote a trailing idle — i.e. a
   * crash-suspended run the recovery sweep must seal. */
  last_status: string | null;
}

/** A crash-suspended session: its JSONL tail is an in-flight status, so a prior
 * run was interrupted without a clean idle. Surfaced by {@link SessionIndex} so
 * a boot sweep can seal+idle only these sessions instead of scanning every one. */
interface SuspendedSession {
  id: string;
  cwd: string;
  lastStatus: string;
}

export interface SessionIndex {
  list(cwd?: string): RichSessionSummary[];
  search(query: string, opts?: { cwd?: string; limit?: number }): RichSessionSummary[];
  /** Sessions whose last recorded status is in-flight (running /
   * waiting_permission) — candidates for crash recovery. Reconciles first. */
  suspended(): SuspendedSession[];
  close(): void;
}

/** Parse a session JSONL the same way extractTitleAndMeta does, plus the first
 * user snippet used for search. Mirrors session-utils semantics so index
 * results equal full-scan results. */
/** Cap the FTS body corpus by CHARACTERS, not lines. The historical 200-line
 * cap bounded nothing — the parse already reads every line of the file — while
 * silently dropping all search coverage of long sessions past line 200. The
 * char budget protects the FTS write from pathological transcripts; realistic
 * long sessions index in full. */
const FTS_BODY_CHAR_CAP = 512 * 1024;

function parseSession(
  dir: string,
  id: string,
): {
  title: string;
  cwd: string;
  mode: string | null;
  model: string | null;
  messageCount: number;
  firstUser: string | null;
  pinned: number;
  archived: number;
  parentId: string | null;
  lastStatus: string | null;
  /** Message text corpus for FTS (bounded by {@link FTS_BODY_CHAR_CAP}). */
  body: string;
} {
  let firstUserText = "";
  let mode: AgentMode | undefined;
  let model: string | undefined;
  let messageCount = 0;
  let lastStatus: string | null = null;
  const bodyParts: string[] = [];
  let bodyLines = 0;
  let bodyChars = 0;
  try {
    for (const e of loadSessionEventsSync(dir, id)) {
      if (e.type === "message") {
        if (e.role === "user" || e.role === "assistant") messageCount++;
        if (e.role === "user" && !firstUserText) {
          const first = e.content.find((b) => b.type === "text");
          if (first && first.type === "text") firstUserText = first.text;
        }
        if (e.role === "assistant" && e.model) model = e.model;
        if (bodyChars < FTS_BODY_CHAR_CAP) {
          bodyLines++;
          for (const b of e.content) {
            if (b.type === "text" && b.text) {
              bodyParts.push(b.text);
              bodyChars += b.text.length;
            }
          }
        }
      } else if (e.type === "model" && e.model) {
        model = e.model;
      } else if (e.type === "mode") {
        mode = e.mode;
      } else if (e.type === "status") {
        lastStatus = e.status;
      }
    }
  } catch {
    /* unreadable → treated as untitled below */
  }
  const sidecarTitle = readSidecar(dir, id, ".title");
  const title = sidecarTitle ?? (firstUserText ? firstUserText.slice(0, 80) : "(untitled)");
  const cwd = readSidecar(dir, id, ".cwd") ?? "(unknown)";
  let pinned = 0;
  let archived = 0;
  const stateRaw = readSidecar(dir, id, ".state");
  if (stateRaw) {
    try {
      const s = JSON.parse(stateRaw) as { pinned?: unknown; archived?: unknown };
      pinned = s.pinned === true ? 1 : 0;
      archived = s.archived === true ? 1 : 0;
    } catch {
      /* corrupt state → defaults */
    }
  }
  return {
    title,
    cwd,
    mode: mode ?? null,
    model: model ?? null,
    messageCount,
    firstUser: firstUserText ? firstUserText.slice(0, 2000) : null,
    pinned,
    archived,
    parentId: forkParentIdSync(dir, id) ?? null,
    lastStatus,
    body: bodyParts.join("\n"),
  };
}

/** Extended session summary with mode, model, and message count. The
 * base `SessionSummary` (in `types.ts`) is kept small for back-compat;
 * `listSessions` and `searchSessions` now return `RichSessionSummary`. */
export interface RichSessionSummary extends SessionSummary {
  mode?: AgentMode;
  model?: string;
  messageCount: number;
  /** Pinned within its workspace (at most one per cwd — see setSessionPinned). */
  pinned?: boolean;
  /** Archived: hidden from the main list, shown under an "Archived" section. */
  archived?: boolean;
  /** Fork parent when this session branched off another — tree grouping in
   * session pickers. Undefined for root sessions. */
  forkedFromId?: string;
  /** Pid of a live process currently holding the single-writer lease, or
   * absent when the session is free. Lets a UI mark a session as being actively
   * written (and whether THIS process is the writer). Enriched on demand. */
  liveWriterPid?: number;
}

function rowToSummary(r: IndexRow): RichSessionSummary {
  return {
    id: r.id,
    title: r.title,
    updatedAt: r.updated_at,
    cwd: r.cwd,
    mode: (r.mode as AgentMode | null) ?? undefined,
    model: r.model ?? undefined,
    messageCount: r.message_count,
    pinned: r.pinned === 1 || undefined,
    archived: r.archived === 1 || undefined,
    forkedFromId: r.parent_id ?? undefined,
  };
}

class SqliteSessionIndex implements SessionIndex {
  private readonly upsert: Database.Statement;
  private readonly del: Database.Statement;
  private readonly selectAll: Database.Statement;
  private readonly ftsUpsert: Database.Statement | null;
  private readonly ftsDel: Database.Statement | null;
  private readonly ftsMatch: Database.Statement | null;
  private readonly ftsLike: Database.Statement | null;

  constructor(
    private readonly db: Database.Database,
    private readonly dir: string,
    ftsEnabled: boolean,
  ) {
    this.upsert = db.prepare(
      `INSERT INTO sessions
         (id,title,cwd,mode,model,message_count,first_user,pinned,archived,parent_id,updated_at,mtime_ms,size_bytes,last_status)
       VALUES (@id,@title,@cwd,@mode,@model,@message_count,@first_user,@pinned,@archived,@parent_id,@updated_at,@mtime_ms,@size_bytes,@last_status)
       ON CONFLICT(id) DO UPDATE SET
         title=@title, cwd=@cwd, mode=@mode, model=@model, message_count=@message_count,
         first_user=@first_user, pinned=@pinned, archived=@archived, parent_id=@parent_id,
         updated_at=@updated_at, mtime_ms=@mtime_ms, size_bytes=@size_bytes, last_status=@last_status`,
    );
    this.del = db.prepare(`DELETE FROM sessions WHERE id = ?`);
    this.selectAll = db.prepare(`SELECT * FROM sessions ORDER BY updated_at DESC`);
    if (ftsEnabled) {
      // Standalone FTS5: delete+insert keeps id↔body in sync with sessions.
      this.ftsDel = db.prepare(`DELETE FROM sessions_fts WHERE id = ?`);
      this.ftsUpsert = db.prepare(`INSERT INTO sessions_fts(id, body) VALUES (?, ?)`);
      this.ftsMatch = db.prepare(
        `SELECT id FROM sessions_fts WHERE sessions_fts MATCH ?`,
      );
      // Trigram matching needs >=3 chars (a shorter query contains no full
      // trigram) — a 2-char CJK word is a perfectly normal search though, so
      // fall back to a bounded LIKE scan for short queries.
      this.ftsLike = db.prepare(
        `SELECT id FROM sessions_fts WHERE body LIKE ? ESCAPE '!' LIMIT 500`,
      );
    } else {
      this.ftsUpsert = null;
      this.ftsDel = null;
      this.ftsMatch = null;
      this.ftsLike = null;
    }
  }

  /** Bring the index in line with the sessions directory. Only re-parses files
   * whose mtime/size changed since they were last indexed. */
  private reconcile(): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return; // dir missing — nothing to index
    }
    // `updatedAt` = the .jsonl mtime (session recency, drives list order).
    // `stamp` = max(.jsonl, .title, .cwd) mtime — the staleness key, so a
    // sidecar edit (title/cwd written after the turn) also triggers re-parse.
    const onDisk = new Map<string, { updatedAt: number; stamp: number; size: number }>();
    for (const name of names) {
      // Index live (`.jsonl`) and cold (`.jsonl.br`) sessions alike so a
      // compressed session stays listable; the staleness key is its own mtime.
      const id = name.endsWith(".jsonl.br")
        ? name.slice(0, -".jsonl.br".length)
        : name.endsWith(".jsonl")
          ? name.slice(0, -".jsonl".length)
          : undefined;
      if (!id) continue;
      try {
        const st = statSync(join(this.dir, name));
        let stamp = st.mtimeMs;
        for (const ext of [".title", ".cwd", ".state"]) {
          try {
            stamp = Math.max(stamp, statSync(join(this.dir, `${id}${ext}`)).mtimeMs);
          } catch {
            /* sidecar absent */
          }
        }
        // A forked child's inherited prefix also changes when its parent does.
        stamp = Math.max(stamp, forkChainStampSync(this.dir, id));
        onDisk.set(id, { updatedAt: st.mtimeMs, stamp, size: st.size });
      } catch {
        /* vanished between readdir and stat */
      }
    }
    const indexed = new Map<string, { mtime_ms: number; size_bytes: number }>();
    for (const r of this.db.prepare(`SELECT id, mtime_ms, size_bytes FROM sessions`).all() as Array<{
      id: string;
      mtime_ms: number;
      size_bytes: number;
    }>) {
      indexed.set(r.id, { mtime_ms: r.mtime_ms, size_bytes: r.size_bytes });
    }

    const reconcileTxn = this.db.transaction(() => {
      // Upsert new/changed.
      for (const [id, st] of onDisk) {
        const prev = indexed.get(id);
        if (prev && prev.mtime_ms === st.stamp && prev.size_bytes === st.size) continue;
        const m = parseSession(this.dir, id);
        this.upsert.run({
          id,
          title: m.title,
          cwd: m.cwd,
          mode: m.mode,
          model: m.model,
          message_count: m.messageCount,
          first_user: m.firstUser,
          parent_id: m.parentId,
          pinned: m.pinned,
          archived: m.archived,
          updated_at: st.updatedAt,
          mtime_ms: st.stamp,
          size_bytes: st.size,
          last_status: m.lastStatus,
        });
        if (this.ftsDel && this.ftsUpsert) {
          try {
            this.ftsDel.run(id);
            this.ftsUpsert.run(id, ftsBody(m.title, m.cwd, m.firstUser, m.body));
          } catch {
            /* FTS write fail-soft — metadata row still valid */
          }
        }
      }
      // Delete rows whose files are gone.
      for (const id of indexed.keys()) {
        if (!onDisk.has(id)) {
          this.del.run(id);
          this.ftsDel?.run(id);
        }
      }
    });
    // IMMEDIATE so only one process reparses a batch at a time; others wait up
    // to busy_timeout then see the committed rows. If the lock can't be taken,
    // proceed with existing rows (bounded staleness, self-heals next call).
    try {
      reconcileTxn.immediate();
    } catch {
      /* SQLITE_BUSY or similar — serve stale rows this call */
    }
  }

  private rows(): RichSessionSummary[] {
    this.reconcile();
    return (this.selectAll.all() as IndexRow[])
      // Drafts (no messages yet) stay out of the sidebar, same as listSessions.
      .filter((r) => r.message_count > 0)
      .map(rowToSummary);
  }

  list(cwd?: string): RichSessionSummary[] {
    const all = this.rows();
    return cwd ? all.filter((s) => sameCwd(s.cwd, cwd)) : all;
  }

  search(query: string, opts: { cwd?: string; limit?: number } = {}): RichSessionSummary[] {
    this.reconcile();
    const q = query.trim().toLowerCase();
    const base = opts.cwd
      ? (this.selectAll.all() as IndexRow[]).filter((r) => sameCwd(r.cwd, opts.cwd))
      : (this.selectAll.all() as IndexRow[]);
    const live = base.filter((r) => r.message_count > 0);
    if (!q) {
      const out = live.map(rowToSummary);
      return opts.limit ? out.slice(0, opts.limit) : out;
    }
    const byId = new Map(live.map((r) => [r.id, r]));
    const scored = new Map<string, { r: IndexRow; score: number }>();
    for (const r of live) {
      if (r.title.toLowerCase().includes(q)) scored.set(r.id, { r, score: 100 });
      else if (
        r.cwd.toLowerCase().includes(q) ||
        (r.first_user ? r.first_user.toLowerCase().includes(q) : false)
      ) {
        scored.set(r.id, { r, score: 1 });
      }
    }
    // FTS5 trigram body hits (CJK-safe). Fail-soft to metadata-only above.
    if (this.ftsMatch && q.length >= 3) {
      try {
        const matchQ = escapeFtsQuery(q);
        for (const row of this.ftsMatch.all(matchQ) as Array<{ id: string }>) {
          const r = byId.get(row.id);
          if (!r) continue;
          const prev = scored.get(r.id);
          if (!prev || prev.score < 10) scored.set(r.id, { r, score: 10 });
        }
      } catch {
        /* MATCH syntax / missing table — keep metadata hits */
      }
    } else if (this.ftsLike && q.length > 0) {
      try {
        const likeQ = `%${q.replace(/[!%_]/g, (c) => `!${c}`)}%`;
        for (const row of this.ftsLike.all(likeQ) as Array<{ id: string }>) {
          const r = byId.get(row.id);
          if (!r) continue;
          const prev = scored.get(r.id);
          if (!prev || prev.score < 10) scored.set(r.id, { r, score: 10 });
        }
      } catch {
        /* keep metadata hits */
      }
    }
    // Stable order across platforms: score, then recency, then id as a final
    // deterministic tie-break. Without the id key, two rows with the same score
    // and the same mtime (common on filesystems with coarse mtime granularity,
    // e.g. some Linux CI runners) would sort nondeterministically.
    const ranked = [...scored.values()];
    ranked.sort(
      (a, b) =>
        b.score - a.score ||
        b.r.updated_at - a.r.updated_at ||
        (a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0),
    );
    const out = ranked.map((s) => rowToSummary(s.r));
    return opts.limit ? out.slice(0, opts.limit) : out;
  }

  suspended(): SuspendedSession[] {
    this.reconcile();
    return (
      this.db
        .prepare(
          `SELECT id, cwd, last_status FROM sessions
             WHERE last_status IN ('running','waiting_permission')`,
        )
        .all() as Array<{ id: string; cwd: string; last_status: string }>
    ).map((r) => ({ id: r.id, cwd: r.cwd, lastStatus: r.last_status }));
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}

/** Open (or create) the shared session index. Returns null on any failure so
 * the caller falls back to the full-scan implementation. `dir` defaults to the
 * sessions directory; tests pass a temp dir. */
/** Load a SQLite implementation for the current runtime. Packaged binaries
 * are Bun-compiled and better-sqlite3 can NEVER load there — Bun refuses its
 * dlopen outright (oven-sh/bun#4290), so no packaging layout can fix it —
 * but Bun ships a builtin `bun:sqlite` with a deliberately compatible API.
 * Under plain Node (dev, npm installs) better-sqlite3 is the implementation.
 *
 * The adapter smooths over `pragma`, the one divergent method: better-sqlite3
 * has a first-class `db.pragma()`, bun:sqlite runs PRAGMA through exec/prepare.
 * Only three pragma shapes are used here: assignment writes, and the simple
 * single-value read of user_version. */
function loadSqlite(): typeof Database | null {
  if ((process.versions as { bun?: string }).bun) {
    try {
      const req = createRequire(import.meta.url);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const BunDatabase = (req("bun:sqlite") as any).Database;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return class BunSqliteAdapter {
        private readonly inner: any;
        constructor(filename: string) {
          this.inner = new BunDatabase(filename);
        }
        exec(sql: string) {
          return this.inner.exec(sql);
        }
        prepare(sql: string) {
          return this.inner.prepare(sql);
        }
        close() {
          return this.inner.close();
        }
        pragma(source: string, options?: { simple?: boolean }) {
          if (options?.simple || !source.includes("=")) {
            const row = this.inner.prepare(`PRAGMA ${source}`).get() as
              | Record<string, unknown>
              | undefined;
            return row ? Object.values(row)[0] : undefined;
          }
          this.inner.exec(`PRAGMA ${source}`);
          return undefined;
        }
      } as unknown as typeof Database;
    } catch {
      /* bun:sqlite unavailable — fall through to better-sqlite3 probe */
    }
  }
  try {
    // Lazy require so a missing/unbuildable native addon degrades to the
    // full-scan path instead of crashing the whole module graph.
    const req = createRequire(import.meta.url);
    return req("better-sqlite3") as typeof Database;
  } catch {
    return null;
  }
}

export function openSessionIndex(dir?: string): SessionIndex | null {
  const sessionsDir = dir ?? getSessionsDir();
  try {
    const DatabaseCtor = loadSqlite();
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
        last_status   TEXT
      );
      CREATE INDEX IF NOT EXISTS sessions_updated_idx ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS sessions_cwd_idx ON sessions(cwd);
      CREATE INDEX IF NOT EXISTS sessions_status_idx ON sessions(last_status);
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
    return new SqliteSessionIndex(db, sessionsDir, ftsEnabled);
  } catch {
    return null;
  }
}

/** Join metadata + message body into one FTS document. */
function ftsBody(
  title: string,
  cwd: string,
  firstUser: string | null,
  body: string,
): string {
  return [title, cwd, firstUser ?? "", body].filter(Boolean).join("\n");
}

/** Escape a user query for FTS5 MATCH (trigram treats it as a phrase). */
function escapeFtsQuery(q: string): string {
  // Wrap as a phrase; escape embedded double-quotes.
  return `"${q.replace(/"/g, '""')}"`;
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
    cachedIndex = openSessionIndex();
  } catch {
    cachedIndex = null;
  }
  return cachedIndex;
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
