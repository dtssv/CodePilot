// session_search / session_read: find the user's past sessions and read them
// back — continuity across conversations ("what did we decide about X?").
// Search runs over the derived SQLite FTS index; reading parses the JSONL
// source of truth directly, so results are never stale-index artifacts.

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ToolDef } from "@codepilot/kernel/types.js";
import { spillHeadTail } from "@codepilot/kernel/spill.js";
import { getSessionIndex } from "@codepilot/session-store/derivedIndex.js";
import { readSessionEventsWithFork } from "@codepilot/session-store/readEvents.js";
import { forkParentIdSync } from "@codepilot/session-store/forkChain.js";
import { getSessionsDir, resolveSessionDir, sameCwd, scanSessionsDirSync } from "@codepilot/session-store/paths.js";
import type { Event } from "@codepilot/contracts/events.js";

const MAX_SNIPPET_CHARS = 200;
const MAX_SNIPPETS_PER_SESSION = 3;
const MAX_READ_OUTPUT_CHARS = 24_000;

const searchSchema = z.object({
  query: z.string().optional().describe("Distinctive keywords, names, numbers or phrases. Omit to list recent sessions."),
  scope: z.enum(["project", "all"]).optional().describe('"project" (default) covers this project directory; "all" covers every project.'),
  limit: z.number().int().min(1).optional().describe("Max sessions. Default 5 when searching, 20 when listing (max 100)."),
  includeSubagents: z.boolean().optional().describe("Include child/forked sessions (default false when listing)."),
});

interface MessageRow {
  turn: number;
  role: string;
  text: string;
  ts?: number | undefined;
}

/** Extract the text of message events with their ordinal turn numbers. */
async function sessionMessages(id: string): Promise<MessageRow[]> {
  const events = await readSessionEventsWithFork(id);
  const rows: MessageRow[] = [];
  let turn = 0;
  for (const e of events) {
    if (e.type !== "message") continue;
    turn++;
    const text = (e.content ?? [])
      .filter((b) => b.type === "text")
      .map((b) => (b as { text?: string | undefined }).text ?? "")
      .join("\n");
    if (text.trim()) rows.push({ turn, role: e.role ?? "?", text, ts: e.ts });
  }
  return rows;
}

function snippets(rows: MessageRow[], query: string): Array<{ turn: number; snippet: string }> {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 1);
  if (terms.length === 0) return [];
  const out: Array<{ turn: number; snippet: string }> = [];
  for (const row of rows) {
    const hay = row.text.toLowerCase();
    const hits = terms.filter((t) => hay.includes(t)).length;
    if (hits === 0) continue;
    const first = Math.min(...terms.filter((t) => hay.includes(t)).map((t) => hay.indexOf(t)));
    const start = Math.max(0, first - 60);
    const snippet = row.text
      .slice(start, start + MAX_SNIPPET_CHARS)
      .replace(/\s+/g, " ")
      .trim();
    out.push({
      turn: row.turn,
      snippet: `${hits}/${terms.length} terms · ${snippet}`,
    });
    if (out.length >= MAX_SNIPPETS_PER_SESSION) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// JSONL full-scan fallback (index unavailable)
// ---------------------------------------------------------------------------

/** Sessions the scan inspects at most — recency-bounded so a huge history
 * cannot make the fallback unbounded; the index is the unbounded path. */
const SCAN_SESSION_CAP = 300;
/** Per-session body corpus cap, mirroring the index's FTS bound. */
const SCAN_BODY_CHAR_CAP = 512 * 1024;

interface ScanRow {
  id: string;
  title?: string | undefined;
  updatedAt?: number | undefined;
  cwd?: string | undefined;
  forkedFromId?: string | undefined;
  /** Pre-extracted message rows (only populated when a query is being matched). */
  rows?: MessageRow[] | undefined;
}

function scanSidecar(dir: string, id: string, ext: string): string | undefined {
  try {
    const v = readFileSync(join(resolveSessionDir(id, dir), `${id}${ext}`), "utf-8").trim();
    return v || undefined;
  } catch {
    return undefined;
  }
}

/** Enumerate session ids (live + cold) newest-first, bounded by SCAN_SESSION_CAP. */
function scanSessionIds(dir: string): { id: string; updatedAt: number }[] {
  const out: { id: string; updatedAt: number }[] = [];
  for (const entry of scanSessionsDirSync(dir)) {
    try {
      out.push({ id: entry.id, updatedAt: statSync(entry.path).mtimeMs });
    } catch {
      /* raced deletion — skip */
    }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out.slice(0, SCAN_SESSION_CAP);
}

/**
 * Full-scan replacement for the SQLite index when the native addon is missing
 * or disabled. Same term semantics as {@link snippets}: whitespace-split terms
 * of length > 1, substring hits over the lowercased body. Listing reads the
 * sidecar files; searching reads each candidate session once and reuses the
 * rows for snippet extraction, so no session is parsed twice.
 */
async function scanSessions(query: string | undefined, cwdFilter: string | undefined): Promise<ScanRow[]> {
  const dir = getSessionsDir();
  const terms = (query ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 1);
  const out: ScanRow[] = [];
  for (const { id, updatedAt } of scanSessionIds(dir)) {
    const cwd = scanSidecar(dir, id, ".cwd");
    if (cwdFilter && (!cwd || !sameCwd(cwd, cwdFilter))) continue;
    const row: ScanRow = {
      id,
      title: scanSidecar(dir, id, ".title"),
      updatedAt,
      cwd,
      forkedFromId: forkParentIdSync(dir, id) ?? undefined,
    };
    if (terms.length === 0) {
      out.push(row);
      continue;
    }
    let rows: MessageRow[];
    try {
      rows = await sessionMessages(id);
    } catch {
      continue; // unreadable — a title-only match still applies below
    }
    const hay =
      `${row.title ?? ""}\n` +
      rows
        .map((r) => r.text)
        .join("\n")
        .slice(0, SCAN_BODY_CHAR_CAP);
    const lowered = hay.toLowerCase();
    const hits = terms.filter((t) => lowered.includes(t)).length;
    if (hits === 0) continue;
    row.rows = rows;
    out.push(row);
  }
  return out;
}

const searchOutputSchema = z.object({
  sessions: z.array(
    z.object({
      id: z.string(),
      title: z.string().optional(),
      updatedAt: z.number().optional(),
      cwd: z.string().optional(),
      snippets: z.array(z.object({ turn: z.number(), snippet: z.string() })),
    }),
  ),
});

export const sessionSearchTool: ToolDef<typeof searchSchema> = {
  name: "session_search",
  exposure: "deferred",
  description:
    "Find the user's past sessions: full-text search over titles and message bodies, or list recent " +
    "sessions when query is omitted. Default scope is this project; scope=all covers every project. " +
    "Returns session ids with matching snippets and turn numbers — follow up with session_read.",
  inputSchema: searchSchema,
  outputSchema: searchOutputSchema,
  permission: "read",
  permissionDomain: { kind: "content" },
  async execute(input, ctx) {
    const index = getSessionIndex();
    const projectOnly = (input.scope ?? "project") === "project";
    const cwdFilter = projectOnly ? ctx.cwd : undefined;
    const limit = Math.min(input.limit ?? (input.query?.trim() ? 5 : 20), 100);
    const includeSub = input.includeSubagents ?? Boolean(input.query?.trim());
    let rows: {
      id: string;
      title?: string | undefined;
      updatedAt?: number | undefined;
      cwd?: string | undefined;
      forkedFromId?: string | undefined;
      rows?: MessageRow[] | undefined;
    }[];
    // Index unavailable (packaged binaries can lack the better-sqlite3 native
    // addon): fall back to scanning the JSONL source of truth directly. The
    // scan is recency-bounded and shares the snippet extractor's parsing, so
    // results equal what the index would have returned for recent sessions.
    const scanning = !index;
    if (scanning) {
      rows = await scanSessions(input.query?.trim() || undefined, cwdFilter);
    } else {
      rows = input.query?.trim()
        ? index!.search(input.query, {
            cwd: cwdFilter,
            limit: Math.max(limit * 4, 20),
          })
        : index!.list(cwdFilter);
    }
    const filtered = rows.filter((s) => includeSub || !s.forkedFromId).slice(0, limit);
    if (filtered.length === 0) {
      return {
        content: input.query?.trim() ? "No sessions match." : "No sessions yet.",
        structuredContent: { sessions: [] },
      };
    }
    const out: string[] = [];
    const structuredSessions: {
      id: string;
      title?: string | undefined;
      updatedAt?: number | undefined;
      cwd?: string | undefined;
      snippets: { turn: number; snippet: string }[];
    }[] = [];
    for (const s of filtered) {
      const updated = s.updatedAt ? new Date(s.updatedAt).toISOString().slice(0, 16).replace("T", " ") : "?";
      const where = sameCwd(s.cwd ?? "", ctx.cwd) ? "this project" : (s.cwd ?? "?");
      out.push(`${s.id} — ${s.title ?? "(untitled)"} · ${updated} · ${where}`);
      const row: (typeof structuredSessions)[number] = {
        id: s.id,
        title: s.title ?? undefined,
        updatedAt: s.updatedAt ?? undefined,
        cwd: s.cwd ?? undefined,
        snippets: [],
      };
      structuredSessions.push(row);
      if (input.query?.trim()) {
        try {
          const messageRows = s.rows ?? (await sessionMessages(s.id));
          for (const snip of snippets(messageRows, input.query)) {
            out.push(`  turn ${snip.turn}: ${snip.snippet}`);
            row.snippets.push(snip);
          }
        } catch {
          /* unreadable session — title row still listed */
        }
      }
    }
    if (scanning) {
      out.push("", `(scanning sessions directly — the SQLite index is unavailable; coverage bounded to the ${SCAN_SESSION_CAP} most recent)`);
    }
    out.push("", "Read one with session_read({ sessionId, turn? }).");
    return {
      content: out.join("\n"),
      structuredContent: { sessions: structuredSessions },
    };
  },
};

const readSchema = z.object({
  sessionId: z.string().describe("Session id from session_search."),
  turn: z.number().int().min(1).optional().describe("Anchor turn number (from a search snippet). Omit to read the newest messages."),
  direction: z.enum(["around", "before", "after"]).optional().describe('Read relative to the anchor (default "around"; without a turn, newest messages).'),
  limit: z.number().int().min(1).max(50).optional().describe("Number of messages. Default 7, max 50."),
  full: z.boolean().optional().describe("Include tool call input/output bodies (bounded). Default false: one-line tool summaries."),
});

export const sessionReadTool: ToolDef<typeof readSchema> = {
  name: "session_read",
  exposure: "deferred",
  description:
    "Read messages from a past session around a turn anchor. Use after session_search to recover " +
    "decisions, results, or context from earlier conversations.",
  inputSchema: readSchema,
  permission: "read",
  permissionDomain: { kind: "content" },
  async execute(input, ctx) {
    let events: Event[];
    try {
      events = await readSessionEventsWithFork(input.sessionId);
    } catch {
      return {
        content: `cannot read session ${input.sessionId}`,
        isError: true,
      };
    }
    if (events.length === 0)
      return {
        content: `session ${input.sessionId} is empty or unknown`,
        isError: true,
      };

    // Flatten to message rows carrying their content blocks.
    const rows: Array<{
      turn: number;
      e: Extract<Event, { type: "message" }>;
    }> = [];
    let turn = 0;
    for (const e of events) {
      if (e.type !== "message") continue;
      turn++;
      rows.push({ turn, e });
    }
    if (rows.length === 0) return { content: `session ${input.sessionId} has no messages` };

    const limit = Math.min(input.limit ?? 7, 50);
    let start: number;
    let end: number;
    if (!input.turn) {
      end = rows.length;
      start = Math.max(0, end - limit);
    } else {
      const anchorIdx = rows.findIndex((r) => r.turn === input.turn);
      if (anchorIdx < 0)
        return {
          content: `no turn ${input.turn} — session has ${rows.length} turns`,
          isError: true,
        };
      const dir = input.direction ?? "around";
      if (dir === "around") {
        start = Math.max(0, anchorIdx - Math.floor(limit / 2));
        end = Math.min(rows.length, start + limit);
        start = Math.max(0, end - limit);
      } else if (dir === "before") {
        end = anchorIdx + 1;
        start = Math.max(0, end - limit);
      } else {
        start = anchorIdx;
        end = Math.min(rows.length, start + limit);
      }
    }

    const out: string[] = [`Session ${input.sessionId} — turns ${rows[start]!.turn}–${rows[end - 1]!.turn} of ${rows.length}`];
    for (const { turn: t, e } of rows.slice(start, end)) {
      const speaker = e.role === "user" ? "User" : "Assistant";
      const parts: string[] = [];
      for (const b of e.content ?? []) {
        if (b.type === "text") parts.push((b as { text?: string | undefined }).text ?? "");
        else if (b.type === "reasoning" && input.full) parts.push(`[thinking] ${(b as { text?: string | undefined }).text ?? ""}`);
        else if (b.type === "tool_use") {
          const name = (b as { name?: string | undefined }).name ?? "?";
          if (input.full) {
            parts.push(`[tool call ${name}] ${JSON.stringify((b as { input?: unknown | undefined }).input ?? {})}`);
          } else {
            parts.push(`[tool call: ${name}]`);
          }
        } else if (b.type === "tool_result") {
          const isErr = (b as { isError?: boolean | undefined }).isError;
          if (input.full) {
            parts.push(`[tool result${isErr ? " ERROR" : ""}] ${String((b as { content?: unknown | undefined }).content ?? "")}`);
          } else if (isErr) {
            parts.push("[tool result: error]");
          }
        }
      }
      const body = parts.join("\n").trim();
      out.push(`\n--- turn ${t} (${speaker}) ---\n${body || "(no text)"}`);
    }
    // Keep the transcript readable inline while preserving the full window in
    // an artifact so the model can page past the inline head/tail.
    const spilled = await spillHeadTail(ctx, out.join("\n"), `session_read:${input.sessionId}`, {
      threshold: MAX_READ_OUTPUT_CHARS,
      head: 14_000,
      tail: 8_000,
    });
    return {
      content: spilled.content,
      ...(spilled.artifactRef ? { artifactRef: spilled.artifactRef } : {}),
    };
  },
};
