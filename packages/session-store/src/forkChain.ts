// Read-time resolution of fork lineage for metadata consumers (list, search,
// retention). The authoritative loader in session-store/read.ts applies the
// model-facing view; these helpers only need the raw merged events.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import type { Event } from "@codepilot/contracts/events.js";
import { parseSessionForkOrigin, parseSessionFormatHeader } from "./format.js";
import { buildBranchPath } from "./treePath.js";
import { getSessionsDir } from "./paths.js";

/** Read a session's JSONL whether live (`.jsonl`) or cold (`.jsonl.br`). */
export function readSessionTextSync(dir: string, id: string): string {
  try {
    return readFileSync(join(dir, `${id}.jsonl`), "utf-8");
  } catch {
    /* try cold */
  }
  try {
    return brotliDecompressSync(readFileSync(join(dir, `${id}.jsonl.br`))).toString("utf-8");
  } catch {
    return "";
  }
}

/** Raw merged events for a session, parent prefix first. Cycle-guarded. */
export function loadSessionEventsSync(
  dir: string,
  id: string,
  seen: Set<string> = new Set(),
): Event[] {
  if (seen.has(id) || seen.size > 32) return [];
  seen.add(id);
  const events: Event[] = [];
  let parentId: string | undefined;
  for (const line of readSessionTextSync(dir, id).split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Event;
      if (parseSessionFormatHeader(parsed) !== null) {
        parentId = parseSessionForkOrigin(parsed)?.sessionId;
        continue;
      }
      events.push(parsed);
    } catch {
      /* skip malformed */
    }
  }
  const base = parentId
    ? [...loadSessionEventsSync(dir, parentId, seen), ...events]
    : events;
  const leaf = (() => {
    try {
      return readFileSync(join(dir, `${id}.leaf`), "utf-8").trim();
    } catch {
      return "";
    }
  })();
  return buildBranchPath(base, leaf || undefined);
}

/** The session's fork parent id from its format header line, or undefined
 * for root sessions. Only the header line is parsed — provenance never
 * appears later in the log. */
export function forkParentIdSync(dir: string, id: string): string | undefined {
  const text = readSessionTextSync(dir, id);
  const nl = text.indexOf("\n");
  const first = nl === -1 ? text : text.slice(0, nl);
  if (!first.trim()) return undefined;
  try {
    return parseSessionForkOrigin(JSON.parse(first))?.sessionId;
  } catch {
    return undefined;
  }
}

/** Newest mtime along this session's fork chain, so a parent append also
 * invalidates the child's derived index row. */
export function forkChainStampSync(
  dir: string,
  id: string,
  seen: Set<string> = new Set(),
): number {
  if (seen.has(id) || seen.size > 32) return 0;
  seen.add(id);
  let stamp = 0;
  let text = "";
  try {
    const st = statSync(join(dir, `${id}.jsonl`));
    stamp = st.mtimeMs;
    text = readFileSync(join(dir, `${id}.jsonl`), "utf-8");
  } catch {
    try {
      const st = statSync(join(dir, `${id}.jsonl.br`));
      stamp = st.mtimeMs;
      text = readSessionTextSync(dir, id);
    } catch {
      return 0;
    }
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Event;
      if (parseSessionFormatHeader(parsed) !== null) {
        const parentId = parseSessionForkOrigin(parsed)?.sessionId;
        if (parentId) stamp = Math.max(stamp, forkChainStampSync(dir, parentId, seen));
        break;
      }
    } catch {
      /* skip malformed */
    }
  }
  return stamp;
}

/** Ids of sessions that name `parentId` as their fork parent — the direct
 * children whose inherited prefix would silently truncate if the parent were
 * deleted. Scans headers only. */
export function forkChildrenIdsSync(parentId: string, dir: string = getSessionsDir()): string[] {
  const children: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return children;
  }
  for (const name of names) {
    const id = name.endsWith(".jsonl.br")
      ? name.slice(0, -".jsonl.br".length)
      : name.endsWith(".jsonl")
        ? name.slice(0, -".jsonl".length)
        : undefined;
    if (!id) continue;
    if (forkParentIdSync(dir, id) === parentId) children.push(id);
  }
  return children;
}

/** Ids that some session file names as its fork parent. Retention must keep
 * these even when they look stale, or children lose their inherited prefix. */
export function referencedSessionIdsSync(dir: string = getSessionsDir()): Set<string> {
  const referenced = new Set<string>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return referenced;
  }
  for (const name of names) {
    const id = name.endsWith(".jsonl.br")
      ? name.slice(0, -".jsonl.br".length)
      : name.endsWith(".jsonl")
        ? name.slice(0, -".jsonl".length)
        : undefined;
    if (!id) continue;
    for (const line of readSessionTextSync(dir, id).split("\n")) {
      if (!line.trim()) continue;
      try {
        const parentId = parseSessionForkOrigin(JSON.parse(line));
        if (parentId) referenced.add(parentId.sessionId);
      } catch {
        /* skip malformed */
      }
      break; // only the header line carries fork provenance
    }
  }
  return referenced;
}
