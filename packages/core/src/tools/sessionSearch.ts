// session_search / session_read: find the user's past sessions and read them
// back — continuity across conversations ("what did we decide about X?").
// Search runs over the derived SQLite FTS index; reading parses the JSONL
// source of truth directly, so results are never stale-index artifacts.

import { z } from "zod";
import type { ToolDef } from "./types.js";
import { getSessionIndex } from "../session/sessionFactory.js";
import { readSessionEventsWithFork } from "../session/sessionIo.js";
import { sameCwd } from "../session/sessionPaths.js";
import type { Event } from "../types.js";

const MAX_SNIPPET_CHARS = 200;
const MAX_SNIPPETS_PER_SESSION = 3;
const MAX_READ_OUTPUT_CHARS = 24_000;

const searchSchema = z.object({
  query: z
    .string()
    .optional()
    .describe('Distinctive keywords, names, numbers or phrases. Omit to list recent sessions.'),
  scope: z
    .enum(["project", "all"])
    .optional()
    .describe('"project" (default) covers this project directory; "all" covers every project.'),
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Max sessions. Default 5 when searching, 20 when listing (max 100)."),
  includeSubagents: z
    .boolean()
    .optional()
    .describe("Include child/forked sessions (default false when listing)."),
});

interface MessageRow {
  turn: number;
  role: string;
  text: string;
  ts?: number;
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
      .map((b) => (b as { text?: string }).text ?? "")
      .join("\n");
    if (text.trim()) rows.push({ turn, role: e.role ?? "?", text, ts: e.ts });
  }
  return rows;
}

function snippets(rows: MessageRow[], query: string): Array<{ turn: number; snippet: string }> {
  const terms = query.toLowerCase().split(/\s+/).filter((t) => t.length > 1);
  if (terms.length === 0) return [];
  const out: Array<{ turn: number; snippet: string }> = [];
  for (const row of rows) {
    const hay = row.text.toLowerCase();
    const hits = terms.filter((t) => hay.includes(t)).length;
    if (hits === 0) continue;
    const first = Math.min(...terms.filter((t) => hay.includes(t)).map((t) => hay.indexOf(t)));
    const start = Math.max(0, first - 60);
    const snippet = row.text.slice(start, start + MAX_SNIPPET_CHARS).replace(/\s+/g, " ").trim();
    out.push({ turn: row.turn, snippet: `${hits}/${terms.length} terms · ${snippet}` });
    if (out.length >= MAX_SNIPPETS_PER_SESSION) break;
  }
  return out;
}

export const sessionSearchTool: ToolDef<typeof searchSchema> = {
  name: "session_search",
  description:
    "Find the user's past sessions: full-text search over titles and message bodies, or list recent " +
    "sessions when query is omitted. Default scope is this project; scope=all covers every project. " +
    "Returns session ids with matching snippets and turn numbers — follow up with session_read.",
  inputSchema: searchSchema,
  permission: "read",
  async execute(input, ctx) {
    const index = getSessionIndex();
    if (!index) {
      return { content: "session index unavailable (SQLite addon missing or disabled)", isError: true };
    }
    const projectOnly = (input.scope ?? "project") === "project";
    const cwdFilter = projectOnly ? ctx.cwd : undefined;
    const limit = Math.min(input.limit ?? (input.query?.trim() ? 5 : 20), 100);
    const rows = input.query?.trim()
      ? index.search(input.query, { cwd: cwdFilter, limit: Math.max(limit * 4, 20) })
      : index.list(cwdFilter);
    const includeSub = input.includeSubagents ?? Boolean(input.query?.trim());
    const filtered = rows
      .filter((s) => includeSub || !(s as { forkedFromId?: string }).forkedFromId)
      .slice(0, limit);
    if (filtered.length === 0) {
      return { content: input.query?.trim() ? "No sessions match." : "No sessions yet." };
    }
    const out: string[] = [];
    for (const s of filtered) {
      const updated = s.updatedAt ? new Date(s.updatedAt).toISOString().slice(0, 16).replace("T", " ") : "?";
      const where = sameCwd(s.cwd ?? "", ctx.cwd) ? "this project" : s.cwd ?? "?";
      out.push(`${s.id} — ${s.title ?? "(untitled)"} · ${updated} · ${where}`);
      if (input.query?.trim()) {
        try {
          const rows = await sessionMessages(s.id);
          for (const snip of snippets(rows, input.query)) {
            out.push(`  turn ${snip.turn}: ${snip.snippet}`);
          }
        } catch {
          /* unreadable session — title row still listed */
        }
      }
    }
    out.push("", "Read one with session_read({ sessionId, turn? }).");
    return { content: out.join("\n") };
  },
};

const readSchema = z.object({
  sessionId: z.string().describe("Session id from session_search."),
  turn: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Anchor turn number (from a search snippet). Omit to read the newest messages."),
  direction: z
    .enum(["around", "before", "after"])
    .optional()
    .describe('Read relative to the anchor (default "around"; without a turn, newest messages).'),
  limit: z.number().int().min(1).max(50).optional().describe("Number of messages. Default 7, max 50."),
  full: z
    .boolean()
    .optional()
    .describe("Include tool call input/output bodies (bounded). Default false: one-line tool summaries."),
});

export const sessionReadTool: ToolDef<typeof readSchema> = {
  name: "session_read",
  description:
    "Read messages from a past session around a turn anchor. Use after session_search to recover " +
    "decisions, results, or context from earlier conversations.",
  inputSchema: readSchema,
  permission: "read",
  async execute(input) {
    let events: Event[];
    try {
      events = await readSessionEventsWithFork(input.sessionId);
    } catch {
      return { content: `cannot read session ${input.sessionId}`, isError: true };
    }
    if (events.length === 0) return { content: `session ${input.sessionId} is empty or unknown`, isError: true };

    // Flatten to message rows carrying their content blocks.
    const rows: Array<{ turn: number; e: Extract<Event, { type: "message" }> }> = [];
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
      if (anchorIdx < 0) return { content: `no turn ${input.turn} — session has ${rows.length} turns`, isError: true };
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
    let budget = MAX_READ_OUTPUT_CHARS;
    for (const { turn: t, e } of rows.slice(start, end)) {
      if (budget <= 0) {
        out.push("[...output budget exhausted — narrow the window]");
        break;
      }
      const speaker = e.role === "user" ? "User" : "Assistant";
      const parts: string[] = [];
      for (const b of e.content ?? []) {
        if (b.type === "text") parts.push((b as { text?: string }).text ?? "");
        else if (b.type === "reasoning" && input.full) parts.push(`[thinking] ${(b as { text?: string }).text ?? ""}`);
        else if (b.type === "tool_use") {
          const name = (b as { name?: string }).name ?? "?";
          if (input.full) {
            parts.push(`[tool call ${name}] ${JSON.stringify((b as { input?: unknown }).input ?? {})}`);
          } else {
            parts.push(`[tool call: ${name}]`);
          }
        } else if (b.type === "tool_result") {
          const isErr = (b as { isError?: boolean }).isError;
          if (input.full) {
            parts.push(`[tool result${isErr ? " ERROR" : ""}] ${String((b as { content?: unknown }).content ?? "")}`);
          } else if (isErr) {
            parts.push("[tool result: error]");
          }
        }
      }
      const body = parts.join("\n").trim();
      const chunk = `\n--- turn ${t} (${speaker}) ---\n${body || "(no text)"}`;
      budget -= chunk.length;
      out.push(chunk);
    }
    return { content: out.join("\n").slice(0, MAX_READ_OUTPUT_CHARS) };
  },
};
