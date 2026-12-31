import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { SessionSummary } from "@codepilot/contracts/session.js";
import type Database from "better-sqlite3";
import { forkParentIdSync } from "./forkChain.js";
import {
  decodeCursor,
  decodeSearchCursor,
  encodeCursor,
  encodeSearchCursor,
  escapeFtsQuery,
  ftsBody,
  type IndexRow,
  parseSession,
  type SuspendedSession,
  sidecars,
  storedCwd,
} from "./indexParse.js";
import { scanSessionsDirSync } from "./paths.js";

/** Summary columns exclude the large `body` and incremental-parse fields so
 * list/search never materialize FTS source text just to map a summary. */
const SUMMARY_COLUMNS =
  "id,title,cwd,mode,model,message_count,first_user,pinned,archived,parent_id,updated_at,mtime_ms,size_bytes,parsed_bytes,prefix_sha,last_status,goal_id,goal_status";
const SUMMARY_COLUMNS_S = SUMMARY_COLUMNS.split(",")
  .map((col) => `s.${col}`)
  .join(",");

interface IndexMetaRow {
  id: string;
  title: string;
  cwd: string;
  first_user: string | null;
  mtime_ms: number;
  size_bytes: number;
  updated_at: number;
  parent_id: string | null;
}

export interface SessionListPage {
  sessions: RichSessionSummary[];
  nextCursor?: string | undefined;
}

export interface SessionSearchPage {
  sessions: RichSessionSummary[];
  nextCursor?: string | undefined;
}

export interface SessionIndex {
  list(cwd?: string, opts?: { fresh?: boolean | undefined }): RichSessionSummary[];
  /** Stable keyset page. `cursor` is the previous page's `nextCursor`. */
  listPage(opts?: { cwd?: string | undefined; limit?: number | undefined; cursor?: string | undefined; fresh?: boolean | undefined }): SessionListPage;
  /** Last indexed snapshot for one session. Does not walk the sessions
   * directory — resume uses this so sticky-model lookup is not a full
   * reconcile. Missing means "unknown", not "does not exist"; callers that
   * need a fresh row should `list()` first or fall back to the JSONL. */
  get(id: string): RichSessionSummary | undefined;
  /** Newest indexed model sticky-candidates, newest-first: sessions in this
   * cwd first (when given), then any cwd. Reads the last indexed snapshot
   * without reconciling — model stickiness tolerates seconds of staleness,
   * and skipping the scan keeps fresh-session creation off the file system. */
  newestModelRows(cwd?: string): Array<{ cwd: string; model: string }>;
  search(
    query: string,
    opts?: {
      cwd?: string | undefined;
      limit?: number | undefined;
      cursor?: string | undefined;
      fresh?: boolean | undefined;
    },
  ): RichSessionSummary[];
  searchPage(
    query: string,
    opts?: {
      cwd?: string | undefined;
      limit?: number | undefined;
      cursor?: string | undefined;
      fresh?: boolean | undefined;
    },
  ): SessionSearchPage;
  /** Sessions whose last recorded status is in-flight (running /
   * waiting_permission) — candidates for crash recovery. Reconciles first. */
  suspended(): SuspendedSession[];
  /** Sessions whose latest persisted goal is still running. Reconciles first. */
  activeGoalSessions(): Array<{ id: string; cwd: string }>;
  /** Drop the reconcile throttle after a known local write. */
  invalidate(): void;
  close(): void;
}

export interface RichSessionSummary extends SessionSummary {
  mode?: AgentMode | undefined;
  model?: string | undefined;
  messageCount: number;
  /** Pinned within its workspace (at most one per cwd — see setSessionPinned). */
  pinned?: boolean | undefined;
  /** Archived: hidden from the main list, shown under an "Archived" section. */
  archived?: boolean | undefined;
  /** Fork parent when this session branched off another — tree grouping in
   * session pickers. Undefined for root sessions. */
  forkedFromId?: string | undefined;
  /** Pid of a live process currently holding the single-writer lease, or
   * absent when the session is free. Lets a UI mark a session as being actively
   * written (and whether THIS process is the writer). Enriched on demand. */
  liveWriterPid?: number | undefined;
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

export class SqliteSessionIndex implements SessionIndex {
  private readonly upsert: Database.Statement;
  private readonly del: Database.Statement;
  private readonly selectById: Database.Statement;
  private readonly selectMeta: Database.Statement;
  private readonly selectPrev: Database.Statement;
  private readonly selectBody: Database.Statement;
  private readonly updateSidecar: Database.Statement;
  private readonly ftsUpsert: Database.Statement | null;
  private readonly ftsDel: Database.Statement | null;
  private readonly ftsMatch: Database.Statement | null;
  private readonly stmtCache = new Map<string, Database.Statement>();
  private lastReconcileAt = 0;

  constructor(
    private readonly db: Database.Database,
    private readonly dir: string,
    ftsEnabled: boolean,
    private readonly reconcileMinIntervalMs = 0,
  ) {
    this.upsert = db.prepare(
      `INSERT INTO sessions
         (id,title,cwd,mode,model,message_count,first_user,pinned,archived,parent_id,updated_at,mtime_ms,size_bytes,parsed_bytes,prefix_sha,body,last_status,goal_id,goal_status)
       VALUES (@id,@title,@cwd,@mode,@model,@message_count,@first_user,@pinned,@archived,@parent_id,@updated_at,@mtime_ms,@size_bytes,@parsed_bytes,@prefix_sha,@body,@last_status,@goal_id,@goal_status)
       ON CONFLICT(id) DO UPDATE SET
         title=@title, cwd=@cwd, mode=@mode, model=@model, message_count=@message_count,
         first_user=@first_user, pinned=@pinned, archived=@archived, parent_id=@parent_id,
         updated_at=@updated_at, mtime_ms=@mtime_ms, size_bytes=@size_bytes, parsed_bytes=@parsed_bytes,
         prefix_sha=@prefix_sha, body=@body, last_status=@last_status, goal_id=@goal_id, goal_status=@goal_status`,
    );
    this.del = db.prepare(`DELETE FROM sessions WHERE id = ?`);
    this.selectById = db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM sessions WHERE id = ?`);
    this.selectMeta = db.prepare(`SELECT id,title,cwd,first_user,mtime_ms,size_bytes,updated_at,parent_id FROM sessions`);
    this.selectPrev = db.prepare(`SELECT * FROM sessions WHERE id = ?`);
    this.selectBody = db.prepare(`SELECT body FROM sessions WHERE id = ?`);
    this.updateSidecar = db.prepare(`UPDATE sessions SET title=?, cwd=?, pinned=?, archived=?, updated_at=?, mtime_ms=? WHERE id=?`);
    if (ftsEnabled) {
      // Standalone FTS5: delete+insert keeps id↔body in sync with sessions.
      this.ftsDel = db.prepare(`DELETE FROM sessions_fts WHERE id = ?`);
      this.ftsUpsert = db.prepare(`INSERT INTO sessions_fts(id, body) VALUES (?, ?)`);
      this.ftsMatch = db.prepare(`SELECT id FROM sessions_fts WHERE sessions_fts MATCH ?`);
    } else {
      this.ftsUpsert = null;
      this.ftsDel = null;
      this.ftsMatch = null;
    }
  }

  private prepareCached(sql: string): Database.Statement {
    let stmt = this.stmtCache.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  /** Bring the index in line with the sessions directory. Only re-parses files
   * whose mtime/size changed since they were last indexed. */
  private reconcile(fresh = true): void {
    const now = Date.now();
    if (!fresh && this.reconcileMinIntervalMs > 0 && this.lastReconcileAt > 0 && now - this.lastReconcileAt < this.reconcileMinIntervalMs) {
      return;
    }
    const entries = scanSessionsDirSync(this.dir);
    // `updatedAt` = the .jsonl mtime (session recency, drives list order).
    // `stamp` = max(.jsonl, .title, .cwd) mtime — the staleness key, so a
    // sidecar edit (title/cwd written after the turn) also triggers re-parse.
    const onDisk = new Map<string, { updatedAt: number; stamp: number; size: number }>();
    const ownStamp = new Map<string, number>();
    const familyNames = new Map<string, Set<string>>();
    const namesIn = (familyDir: string): Set<string> => {
      const cached = familyNames.get(familyDir);
      if (cached) return cached;
      const names = new Set<string>();
      try {
        for (const name of readdirSync(familyDir)) names.add(name);
      } catch {
        /* family dir vanished */
      }
      familyNames.set(familyDir, names);
      return names;
    };
    for (const entry of entries) {
      // Index live (`.jsonl`) and cold (`.jsonl.br`) sessions alike so a
      // compressed session stays listable; the staleness key is its own mtime.
      const id = entry.id;
      try {
        const st = statSync(entry.path);
        let stamp = st.mtimeMs;
        // Sidecars live in the transcript's own directory — flat legacy or
        // date-tiered alike — so the scan entry's path pins the family dir.
        // One readdir per family dir avoids a failed stat for every missing
        // sidecar; on hosts with expensive file IO that miss tax dominated list.
        const familyDir = dirname(entry.path);
        const present = namesIn(familyDir);
        for (const ext of [".title", ".cwd", ".state"]) {
          if (!present.has(`${id}${ext}`)) continue;
          try {
            stamp = Math.max(stamp, statSync(join(familyDir, `${id}${ext}`)).mtimeMs);
          } catch {
            /* sidecar vanished between readdir and stat */
          }
        }
        ownStamp.set(id, stamp);
        onDisk.set(id, { updatedAt: st.mtimeMs, stamp, size: st.size });
      } catch {
        /* vanished between readdir and stat */
      }
    }
    const indexedMeta = new Map<string, IndexMetaRow>();
    for (const r of this.selectMeta.all() as IndexMetaRow[]) indexedMeta.set(r.id, r);
    // Chain stamps use cached parent ids for already-indexed sessions so a
    // warm list never reopens JSONL. New files still read only the header.
    const parentOf = (id: string): string | undefined => {
      if (indexedMeta.has(id)) return indexedMeta.get(id)?.parent_id ?? undefined;
      return forkParentIdSync(this.dir, id);
    };
    const chainStamp = (id: string, seen: Set<string> = new Set()): number => {
      if (seen.has(id) || seen.size > 32) return 0;
      seen.add(id);
      let stamp = ownStamp.get(id) ?? 0;
      const parentId = parentOf(id);
      if (parentId) stamp = Math.max(stamp, chainStamp(parentId, seen));
      return stamp;
    };
    for (const [id, row] of onDisk) {
      row.stamp = Math.max(row.stamp, chainStamp(id));
    }

    // Parse changed transcripts OUTSIDE the write transaction: file IO and
    // hashing under SQLite's IMMEDIATE lock blocks every other process.
    const parseJobs: Array<{
      id: string;
      st: { updatedAt: number; stamp: number; size: number };
      m: ReturnType<typeof parseSession>;
    }> = [];
    const sidecarJobs: Array<{
      id: string;
      st: { updatedAt: number; stamp: number; size: number };
      meta: IndexMetaRow;
      side: ReturnType<typeof sidecars>;
    }> = [];
    for (const [id, st] of onDisk) {
      const meta = indexedMeta.get(id);
      if (meta && meta.mtime_ms === st.stamp && meta.size_bytes === st.size) continue;
      if (meta && meta.updated_at === st.updatedAt && meta.size_bytes === st.size) {
        // Sidecar-only change (title/cwd/state): no JSONL reparse or hashing.
        sidecarJobs.push({ id, st, meta, side: sidecars(this.dir, id, meta.first_user ?? "") });
        continue;
      }
      const prev = meta ? (this.selectPrev.get(id) as IndexRow | undefined) : undefined;
      const parentId = prev?.parent_id ?? forkParentIdSync(this.dir, id) ?? null;
      const parentPrev = parentId ? indexedMeta.get(parentId) : undefined;
      const parentNow = parentId ? onDisk.get(parentId) : undefined;
      const parentChanged = Boolean(
        parentId && (!parentPrev || !parentNow || parentPrev.size_bytes !== parentNow.size || parentPrev.mtime_ms !== parentNow.stamp),
      );
      const m = parseSession(
        this.dir,
        id,
        prev
          ? {
              parsedBytes: prev.parsed_bytes ?? 0,
              indexedSize: prev.size_bytes,
              size: st.size,
              prefixSha: prev.prefix_sha ?? "",
              parentId,
              parentChanged,
              firstUser: prev.first_user,
              mode: prev.mode,
              model: prev.model,
              messageCount: prev.message_count,
              lastStatus: prev.last_status,
              goalId: prev.goal_id ?? null,
              goalStatus: prev.goal_status ?? null,
              body: prev.body ?? "",
            }
          : undefined,
      );
      parseJobs.push({ id, st, m });
    }
    const deletes: string[] = [];
    for (const id of indexedMeta.keys()) {
      if (!onDisk.has(id)) deletes.push(id);
    }

    const reconcileTxn = this.db.transaction(() => {
      for (const { id, st, meta, side } of sidecarJobs) {
        this.updateSidecar.run(side.title, side.cwd, side.pinned, side.archived, st.updatedAt, st.stamp, id);
        if ((side.title !== meta.title || side.cwd !== meta.cwd) && this.ftsDel && this.ftsUpsert) {
          try {
            const bodyRow = this.selectBody.get(id) as { body?: string | null | undefined } | undefined;
            this.ftsDel.run(id);
            this.ftsUpsert.run(id, ftsBody(side.title, side.cwd, meta.first_user, bodyRow?.body ?? ""));
          } catch {
            /* FTS write fail-soft — metadata row still valid */
          }
        }
      }
      // Upsert new/changed.
      for (const { id, st, m } of parseJobs) {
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
          parsed_bytes: m.parsedBytes,
          prefix_sha: m.prefixSha,
          body: m.body,
          last_status: m.lastStatus,
          goal_id: m.goalId,
          goal_status: m.goalStatus,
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
      for (const id of deletes) {
        this.del.run(id);
        this.ftsDel?.run(id);
      }
    });
    // IMMEDIATE so only one process writes a batch at a time; others wait up
    // to busy_timeout then see the committed rows. If the lock can't be taken,
    // proceed with existing rows (bounded staleness, self-heals next call).
    try {
      reconcileTxn.immediate();
      this.lastReconcileAt = Date.now();
    } catch {
      /* SQLITE_BUSY or similar — serve stale rows this call */
    }
  }

  invalidate(): void {
    this.lastReconcileAt = 0;
  }

  private listSql(opts: { cwd?: string | undefined; limit?: number | undefined; cursor?: string | undefined; fresh?: boolean | undefined }): IndexRow[] {
    this.reconcile(opts.fresh !== false);
    const clauses = ["message_count > 0"];
    const params: unknown[] = [];
    if (opts.cwd) {
      clauses.push("cwd = ?");
      params.push(storedCwd(opts.cwd));
    }
    const decoded = opts.cursor ? decodeCursor(opts.cursor) : undefined;
    if (decoded) {
      clauses.push("(updated_at < ? OR (updated_at = ? AND id > ?))");
      params.push(decoded.updatedAt, decoded.updatedAt, decoded.id);
    }
    const limitSql = opts.limit !== undefined ? " LIMIT ?" : "";
    if (opts.limit !== undefined) params.push(opts.limit);
    return this.prepareCached(
      `SELECT ${SUMMARY_COLUMNS} FROM sessions WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, id ASC${limitSql}`,
    ).all(...params) as IndexRow[];
  }

  list(cwd?: string, opts?: { fresh?: boolean | undefined }): RichSessionSummary[] {
    return this.listSql({
      ...(cwd ? { cwd } : {}),
      ...(opts?.fresh !== undefined ? { fresh: opts.fresh } : {}),
    }).map(rowToSummary);
  }

  listPage(opts: { cwd?: string | undefined; limit?: number | undefined; cursor?: string | undefined; fresh?: boolean | undefined } = {}): SessionListPage {
    const limit = opts.limit ?? 50;
    const rows = this.listSql({ ...opts, limit: limit + 1 });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      sessions: page.map(rowToSummary),
      ...(rows.length > limit && last ? { nextCursor: encodeCursor(last.updated_at, last.id) } : {}),
    };
  }

  get(id: string): RichSessionSummary | undefined {
    const row = this.selectById.get(id) as IndexRow | undefined;
    if (!row || row.message_count <= 0) return undefined;
    return rowToSummary(row);
  }

  newestModelRows(cwd?: string): Array<{ cwd: string; model: string }> {
    const rows = this.prepareCached(
      `SELECT cwd, model FROM sessions
         WHERE message_count > 0 AND model IS NOT NULL AND model != ''
         ORDER BY updated_at DESC, id ASC`,
    ).all() as Array<{ cwd: string; model: string }>;
    if (!cwd) return rows;
    const want = storedCwd(cwd);
    const same = rows.filter((r) => r.cwd === want);
    const rest = rows.filter((r) => r.cwd !== want);
    return [...same, ...rest];
  }

  search(
    query: string,
    opts: {
      cwd?: string | undefined;
      limit?: number | undefined;
      cursor?: string | undefined;
      fresh?: boolean | undefined;
    } = {},
  ): RichSessionSummary[] {
    return this.searchPage(query, opts).sessions;
  }

  searchPage(
    query: string,
    opts: {
      cwd?: string | undefined;
      limit?: number | undefined;
      cursor?: string | undefined;
      fresh?: boolean | undefined;
    } = {},
  ): SessionSearchPage {
    const q = query.trim().toLowerCase();
    if (!q) {
      if (opts.limit === undefined && !opts.cursor) {
        return { sessions: this.list(opts.cwd, opts.fresh !== undefined ? { fresh: opts.fresh } : undefined) };
      }
      return this.listPage(opts);
    }
    this.reconcile(opts.fresh !== false);
    const like = `%${q.replace(/[!%_]/g, (c) => `!${c}`)}%`;
    const titleLike = like;
    const ftsEnabled = Boolean(this.ftsMatch);
    const useMatch = ftsEnabled && q.length >= 3;
    const ftsPredicate = ftsEnabled
      ? useMatch
        ? `s.id IN (SELECT id FROM sessions_fts WHERE sessions_fts MATCH ?)`
        : `s.id IN (SELECT id FROM sessions_fts WHERE body LIKE ? ESCAPE '!')`
      : "0";
    const ftsParam = useMatch ? escapeFtsQuery(q) : like;
    const scoreSql = ftsEnabled
      ? `CASE WHEN lower(s.title) LIKE ? ESCAPE '!' THEN 100 WHEN ${ftsPredicate} THEN 10 ELSE 1 END`
      : `CASE WHEN lower(s.title) LIKE ? ESCAPE '!' THEN 100 ELSE 1 END`;
    const clauses = ["s.message_count > 0"];
    const params: unknown[] = [];
    if (ftsEnabled) {
      params.push(titleLike, ftsParam);
    } else {
      params.push(titleLike);
    }
    if (opts.cwd) {
      clauses.push("s.cwd = ?");
      params.push(storedCwd(opts.cwd));
    }
    const matchClauses = ["lower(s.title) LIKE ? ESCAPE '!'", "lower(s.cwd) LIKE ? ESCAPE '!'", "lower(ifnull(s.first_user, '')) LIKE ? ESCAPE '!'"];
    params.push(like, like, like);
    if (ftsEnabled) {
      matchClauses.push(ftsPredicate);
      params.push(ftsParam);
    }
    clauses.push(`(${matchClauses.join(" OR ")})`);
    const decoded = opts.cursor ? decodeSearchCursor(opts.cursor) : undefined;
    const rankedSql = `SELECT ${SUMMARY_COLUMNS_S}, ${scoreSql} AS search_score
         FROM sessions s
         WHERE ${clauses.join(" AND ")}`;
    const pageClauses: string[] = [];
    if (decoded) {
      pageClauses.push("(search_score < ? OR (search_score = ? AND updated_at < ?) OR (search_score = ? AND updated_at = ? AND id > ?))");
      params.push(decoded.score, decoded.score, decoded.updatedAt, decoded.score, decoded.updatedAt, decoded.id);
    }
    const limit = opts.limit;
    const limitSql = limit !== undefined ? " LIMIT ?" : "";
    if (limit !== undefined) params.push(limit + 1);
    const rows = this.prepareCached(
      `SELECT * FROM (${rankedSql}) ranked
         ${pageClauses.length ? `WHERE ${pageClauses.join(" AND ")}` : ""}
         ORDER BY search_score DESC, updated_at DESC, id ASC${limitSql}`,
    ).all(...params) as Array<IndexRow & { search_score: number }>;
    if (limit === undefined) {
      return { sessions: rows.map(rowToSummary) };
    }
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      sessions: page.map(rowToSummary),
      ...(rows.length > limit && last
        ? {
            nextCursor: encodeSearchCursor(last.search_score, last.updated_at, last.id),
          }
        : {}),
    };
  }

  suspended(): SuspendedSession[] {
    this.reconcile();
    return (
      this.prepareCached(
        `SELECT id, cwd, last_status FROM sessions
             WHERE last_status IN ('running','waiting_permission')`,
      ).all() as Array<{ id: string; cwd: string; last_status: string }>
    ).map((r) => ({ id: r.id, cwd: r.cwd, lastStatus: r.last_status }));
  }

  activeGoalSessions(): Array<{ id: string; cwd: string }> {
    this.reconcile();
    return this.prepareCached(`SELECT id, cwd FROM sessions WHERE goal_status = 'running'`).all() as Array<{
      id: string;
      cwd: string;
    }>;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}
