import { mkdir, mkdir as mkdirIo, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { extractTitleAndMeta } from "@codepilot/context/sessionTitle.js";
import type { Event } from "@codepilot/contracts/events.js";
import { atomicWriteFile } from "@codepilot/platform/atomicWrite.js";
import { loadCwdFromDisk } from "@codepilot/session-store/cwdSidecar.js";
import type { RichSessionSummary } from "@codepilot/session-store/derivedIndex.js";
import { getSessionIndex, invalidateSessionIndex } from "@codepilot/session-store/derivedIndex.js";
import { forkParentIdSync } from "@codepilot/session-store/forkChain.js";
import { SESSIONS_DIR, sameCwd, scanSessionsDir, sessionPath, stateSidecarPath } from "@codepilot/session-store/paths.js";
import { loadSessionState, readSessionSearchCorpus, type SessionState } from "@codepilot/session-store/sessionIo.js";

export function countMessages(events: ReadonlyArray<Event>): number {
  let n = 0;
  for (const e of events) {
    if (e.type === "message" && (e.role === "user" || e.role === "assistant")) n++;
  }
  return n;
}

async function writeSessionState(id: string, state: SessionState): Promise<void> {
  // The sidecar lives in the session's own directory — flat legacy or the
  // date-tiered layout for new sessions — so create the family dir itself.
  await mkdirIo(dirname(stateSidecarPath(id)), { recursive: true });
  const clean: SessionState = {};
  if (state.pinned) clean.pinned = true;
  if (state.archived) clean.archived = true;
  // Atomic tmp+rename: a crash or concurrent reader mid-write must never see a
  // truncated state file — loadSessionState fails soft to defaults, so one torn
  // write silently resets pin/archive flags across every client. Multi-client
  // concurrent writers can still lost-update (last-writer-wins), but never corrupt.
  await atomicWriteFile(stateSidecarPath(id), JSON.stringify(clean), "utf-8");
  invalidateSessionIndex();
}

/** Archive / unarchive a session. Archiving also clears its pin (a hidden
 * session must not stay the workspace's pinned one). */
export async function setSessionArchived(id: string, archived: boolean): Promise<void> {
  const state = await loadSessionState(id);
  state.archived = archived || undefined;
  if (archived) state.pinned = undefined;
  await writeSessionState(id, state);
}

/** Pin / unpin a session. Pin is **one-per-workspace**: pinning a session
 * clears the pin on every other session sharing its cwd, so each workspace has
 * at most one pinned conversation at a time. */
export async function setSessionPinned(id: string, pinned: boolean): Promise<void> {
  const state = await loadSessionState(id);
  if (!pinned) {
    state.pinned = undefined;
    await writeSessionState(id, state);
    return;
  }
  // Enforce one-per-workspace: find this session's cwd, clear other pins there.
  const myCwd = (await loadCwdFromDisk(id)) ?? "(unknown)";
  const all = await listSessionsFullScan();
  await Promise.all(all.filter((s) => s.id !== id && s.pinned && sameCwd(s.cwd, myCwd)).map((s) => setSessionPinned(s.id, false)));
  state.pinned = true;
  state.archived = undefined; // pinning un-archives
  await writeSessionState(id, state);
}

// SQLite metadata index. Opened lazily and cached per process. The
// daemon and standalone CLI each hold their own handle to the shared index.db;
// cross-process safety comes from WAL + busy_timeout inside sessionIndex.ts.
/**
 * List session summaries (title, model, mode, message count, mtime).
 * Filter by cwd or search via `searchSessions`.
 */
export async function listSessions(cwd?: string, opts?: { fresh?: boolean | undefined }): Promise<RichSessionSummary[]> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  // Fast path: SQLite metadata index (reconciles only changed sessions).
  const index = getSessionIndex();
  if (index) {
    try {
      return index.list(cwd, opts);
    } catch {
      // Any index error → fall through to the authoritative full scan.
    }
  }
  return listSessionsFullScan(cwd);
}

/** Sessions whose latest persisted goal is still running. Boot recovery uses
 * this so it only opens transcripts that can actually need resuming. Without
 * a usable index it falls back to all sessions (the full scan remains correct). */
export async function listActiveGoalSessions(): Promise<Array<{ id: string; cwd: string }>> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  const index = getSessionIndex();
  if (index) {
    try {
      return index.activeGoalSessions();
    } catch {
      /* fall through to the authoritative scan */
    }
  }
  return (await listSessionsFullScan()).map((s) => ({ id: s.id, cwd: s.cwd }));
}

export async function listSessionsPage(
  opts: { cwd?: string | undefined; limit?: number | undefined; cursor?: string | undefined; fresh?: boolean | undefined } = {},
): Promise<{
  sessions: RichSessionSummary[];
  nextCursor?: string | undefined;
}> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  const index = getSessionIndex();
  if (index) {
    try {
      return index.listPage(opts);
    } catch {
      /* fall through to the full scan */
    }
  }
  const all = await listSessionsFullScan(opts.cwd);
  const limit = opts.limit ?? 50;
  let start = 0;
  if (opts.cursor) {
    const idx = all.findIndex((s) => s.id === opts.cursor);
    start = idx >= 0 ? idx + 1 : 0;
  }
  const sessions = all.slice(start, start + limit);
  const last = sessions[sessions.length - 1];
  return {
    sessions,
    ...(start + limit < all.length && last ? { nextCursor: last.id } : {}),
  };
}

async function listSessionsFullScan(cwd?: string): Promise<RichSessionSummary[]> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  // Enumerate live (`.jsonl`) and cold (`.jsonl.br`) sessions alike, across
  // both the flat legacy layout and the date-tiered one. A cold session's
  // mtime (on the `.jsonl.br`) is its updatedAt; its content is read
  // transparently by `extractTitleAndMeta`.
  const entries = await scanSessionsDir(SESSIONS_DIR);
  const summaries: RichSessionSummary[] = [];
  for (const entry of entries) {
    const id = entry.id;
    try {
      const st = await stat(entry.path);
      const derived = await extractTitleAndMeta(sessionPath(id), id);
      const state = await loadSessionState(id);
      summaries.push({
        id,
        title: derived.title,
        updatedAt: st.mtimeMs,
        // Never invent cwd from the filter arg — that made every session
        // appear bound to whichever workspace you asked about.
        cwd: derived.cwd ?? "(unknown)",
        mode: derived.mode,
        model: derived.model,
        messageCount: derived.messageCount,
        pinned: state.pinned,
        archived: state.archived,
        forkedFromId: forkParentIdSync(SESSIONS_DIR, id),
      });
    } catch {
      /* skip */
    }
  }
  // Filter by cwd when given (strict — unknown cwd sessions are excluded).
  let filtered = cwd ? summaries.filter((s) => sameCwd(s.cwd, cwd)) : summaries;
  // Drafts: session/new creates a live session before any prompt. Keep it
  // out of the sidebar until the user actually sends a message.
  filtered = filtered.filter((s) => s.messageCount > 0);
  filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  return filtered;
}

/**
 * Search session summaries by title or content (case-insensitive). Returns
 * matches sorted by recency.
 */
export async function searchSessions(
  query: string,
  opts: {
    cwd?: string | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
    fresh?: boolean | undefined;
  } = {},
): Promise<RichSessionSummary[]> {
  const page = await searchSessionsPage(query, opts);
  return page.sessions;
}

export async function searchSessionsPage(
  query: string,
  opts: {
    cwd?: string | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
    fresh?: boolean | undefined;
  } = {},
): Promise<{
  sessions: RichSessionSummary[];
  nextCursor?: string | undefined;
}> {
  const index = getSessionIndex();
  if (index) {
    try {
      return index.searchPage(query, opts);
    } catch {
      /* fall through to full-scan search */
    }
  }
  const sessions = await searchSessionsFullScan(query, opts);
  return { sessions };
}

async function searchSessionsFullScan(query: string, opts: { cwd?: string | undefined; limit?: number | undefined } = {}): Promise<RichSessionSummary[]> {
  const all = await listSessionsFullScan(opts.cwd);
  if (!query.trim()) return all;
  const q = query.toLowerCase();
  const matches: Array<{ s: RichSessionSummary; score: number }> = [];
  for (const s of all) {
    if (s.title.toLowerCase().includes(q)) {
      matches.push({ s, score: 100 });
      continue;
    }
    // Look at the persisted content for richer matching.
    const content = await readSessionSearchCorpus(s.id);
    if (content.toLowerCase().includes(q)) {
      matches.push({ s, score: 1 });
    }
  }
  matches.sort((a, b) => b.score - a.score || b.s.updatedAt - a.s.updatedAt);
  const out = matches.map((m) => m.s);
  return opts.limit ? out.slice(0, opts.limit) : out;
}
