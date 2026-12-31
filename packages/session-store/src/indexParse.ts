import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import { forkParentIdSync, loadSessionEventsSync, loadSessionEventsWithOwnTextSync } from "./forkChain.js";
import { parseSessionLines } from "./forkMerge.js";
import { normalizeCwd, resolveSessionDir } from "./paths.js";

function readSidecarIn(familyDir: string, id: string, ext: string): string | null {
  try {
    const v = readFileSync(join(familyDir, `${id}${ext}`), "utf-8").trim();
    return v || null;
  } catch {
    return null;
  }
}

export function readSidecar(dir: string, id: string, ext: string): string | null {
  return readSidecarIn(resolveSessionDir(id, dir), id, ext);
}

export function encodeCursor(updatedAt: number, id: string): string {
  return Buffer.from(`${updatedAt}\t${id}`, "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { updatedAt: number; id: string } | undefined {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const tab = raw.indexOf("\t");
    if (tab <= 0) return undefined;
    const updatedAt = Number(raw.slice(0, tab));
    const id = raw.slice(tab + 1);
    if (!Number.isFinite(updatedAt) || !id) return undefined;
    return { updatedAt, id };
  } catch {
    return undefined;
  }
}

export function encodeSearchCursor(score: number, updatedAt: number, id: string): string {
  return Buffer.from(`${score}\t${updatedAt}\t${id}`, "utf8").toString("base64url");
}

export function decodeSearchCursor(cursor: string): { score: number; updatedAt: number; id: string } | undefined {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const first = raw.indexOf("\t");
    const second = raw.indexOf("\t", first + 1);
    if (first <= 0 || second <= first) return undefined;
    const score = Number(raw.slice(0, first));
    const updatedAt = Number(raw.slice(first + 1, second));
    const id = raw.slice(second + 1);
    if (!Number.isFinite(score) || !Number.isFinite(updatedAt) || !id) return undefined;
    return { score, updatedAt, id };
  } catch {
    return undefined;
  }
}

export function storedCwd(cwd: string): string {
  return cwd === "(unknown)" ? cwd : normalizeCwd(cwd);
}

export interface IndexRow {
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
  parsed_bytes: number;
  prefix_sha: string;
  body: string | null;
  /** The last `status` value in the JSONL: "running"/"waiting_permission"
   * mark a session whose owning process never wrote a trailing idle — i.e. a
   * crash-suspended run the recovery sweep must seal. */
  last_status: string | null;
  /** Latest goal id and its status, so boot recovery can skip sessions that
   * have no unfinished goal without reading their transcripts. */
  goal_id?: string | null;
  goal_status?: string | null;
}

/** A crash-suspended session: its JSONL tail is an in-flight status, so a prior
 * run was interrupted without a clean idle. Surfaced by {@link SessionIndex} so
 * a boot sweep can seal+idle only these sessions instead of scanning every one. */
export interface SuspendedSession {
  id: string;
  cwd: string;
  lastStatus: string;
}

export const FTS_BODY_CHAR_CAP = 512 * 1024;

export type ParsedIndexMeta = {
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
  goalId: string | null;
  goalStatus: string | null;
  body: string;
  parsedBytes: number;
  prefixSha: string;
};

export function foldEvents(
  events: Iterable<Event>,
  seed: {
    firstUserText: string;
    mode?: AgentMode | undefined;
    model?: string | undefined;
    messageCount: number;
    lastStatus: string | null;
    goalId?: string | null | undefined;
    goalStatus?: string | null | undefined;
    bodyParts: string[];
    bodyChars: number;
  },
): typeof seed {
  for (const e of events) {
    if (e.type === "message") {
      const role = e.role;
      if (role === "user" || role === "assistant") seed.messageCount++;
      if (role === "user" && !seed.firstUserText) {
        const first = e.content.find((b) => b.type === "text");
        const shown = e.displayAs?.trim();
        const text = shown ? shown.replace(/^\/[a-zA-Z][\w-]*\s+/, "").trim() : first?.type === "text" ? first.text.trim() : "";
        if (text) seed.firstUserText = text;
      }
      if (role === "assistant" && e.model) seed.model = e.model;
      if (seed.bodyChars < FTS_BODY_CHAR_CAP) {
        for (const b of e.content) {
          if (b.type === "text" && b.text) {
            seed.bodyParts.push(b.text);
            seed.bodyChars += b.text.length;
          }
        }
      }
    } else if (e.type === "model" && e.model) {
      seed.model = e.model;
    } else if (e.type === "mode") {
      seed.mode = e.mode;
    } else if (e.type === "status") {
      seed.lastStatus = e.status;
    } else if (e.type === "goal_request" && e.goalId) {
      seed.goalId = e.goalId;
      seed.goalStatus = "running";
    } else if (e.type === "goal_progress" && e.goalId) {
      seed.goalId = e.goalId;
      seed.goalStatus = e.status;
    } else if (e.type === "goal_status") {
      if (seed.goalId && (!e.goalId || e.goalId === seed.goalId)) {
        seed.goalStatus = e.status;
      }
    }
  }
  return seed;
}

export function liveSessionPath(dir: string, id: string): string {
  return join(resolveSessionDir(id, dir), `${id}.jsonl`);
}

export function readFileFromOffset(path: string, offset: number, size: number): string {
  const fd = openSync(path, "r");
  try {
    const len = Math.max(0, size - offset);
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, offset);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function completePrefix(text: string): { text: string; bytes: number } {
  if (text.endsWith("\n")) {
    return { text, bytes: Buffer.byteLength(text, "utf8") };
  }
  const nl = text.lastIndexOf("\n");
  if (nl < 0) return { text: "", bytes: 0 };
  const kept = text.slice(0, nl + 1);
  return { text: kept, bytes: Buffer.byteLength(kept, "utf8") };
}

/** Byte offset of the last complete JSONL line. A torn tail is excluded so
 * the next incremental read starts at the unfinished fragment, not after it. */
export function prefixSha256(path: string, bytes: number): string {
  if (bytes <= 0) return "";
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    if (n !== bytes) return "";
    return createHash("sha256").update(buf).digest("hex");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

function sha256Prefix(buf: Buffer, bytes: number): string {
  if (bytes <= 0) return "";
  return createHash("sha256").update(buf.subarray(0, bytes)).digest("hex");
}

function completeBytesInBuffer(buf: Buffer): number {
  if (buf.length === 0) return 0;
  if (buf[buf.length - 1] === 0x0a) return buf.length;
  const idx = buf.lastIndexOf(0x0a);
  return idx + 1;
}

export function completeFileBytes(path: string, size: number): number {
  if (size <= 0) return 0;
  const fd = openSync(path, "r");
  try {
    const window = Math.min(size, 64 * 1024);
    const buf = Buffer.alloc(window);
    const n = readSync(fd, buf, 0, window, size - window);
    const slice = buf.subarray(0, n);
    if (slice.length > 0 && slice[slice.length - 1] === 0x0a) return size;
    const nl = slice.lastIndexOf(0x0a);
    if (nl < 0) return size > window ? size - window : 0;
    return size - window + nl + 1;
  } finally {
    closeSync(fd);
  }
}

export function sidecars(
  dir: string,
  id: string,
  firstUserText: string,
): {
  title: string;
  cwd: string;
  pinned: number;
  archived: number;
} {
  const familyDir = resolveSessionDir(id, dir);
  const sidecarTitle = readSidecarIn(familyDir, id, ".title");
  const title = sidecarTitle ?? (firstUserText ? firstUserText.slice(0, 80) : "(untitled)");
  const cwd = storedCwd(readSidecarIn(familyDir, id, ".cwd") ?? "(unknown)");
  let pinned = 0;
  let archived = 0;
  const stateRaw = readSidecarIn(familyDir, id, ".state");
  if (stateRaw) {
    try {
      const s = JSON.parse(stateRaw) as {
        pinned?: unknown | undefined;
        archived?: unknown | undefined;
      };
      pinned = s.pinned === true ? 1 : 0;
      archived = s.archived === true ? 1 : 0;
    } catch {
      /* corrupt state → defaults */
    }
  }
  return { title, cwd, pinned, archived };
}

export function parseSession(
  dir: string,
  id: string,
  prev?: {
    parsedBytes: number;
    indexedSize: number;
    size: number;
    prefixSha: string;
    parentId?: string | null | undefined;
    parentChanged: boolean;
    firstUser: string | null;
    mode: string | null;
    model: string | null;
    messageCount: number;
    lastStatus: string | null;
    goalId?: string | null | undefined;
    goalStatus?: string | null | undefined;
    body: string;
  },
): ParsedIndexMeta {
  const parentId = prev && prev.parentId !== undefined ? prev.parentId : (forkParentIdSync(dir, id) ?? null);
  let seed = {
    firstUserText: "",
    mode: undefined as AgentMode | undefined,
    model: undefined as string | undefined,
    messageCount: 0,
    lastStatus: null as string | null,
    goalId: null as string | null,
    goalStatus: null as string | null,
    bodyParts: [] as string[],
    bodyChars: 0,
  };
  let parsedBytes = 0;
  let prefixSha = "";
  const live = liveSessionPath(dir, id);
  let liveBuf: Buffer | null = null;
  try {
    liveBuf = readFileSync(live);
  } catch {
    liveBuf = null;
  }
  const liveSize = liveBuf ? liveBuf.length : 0;
  const canIncrement =
    liveBuf !== null &&
    prev !== undefined &&
    !prev.parentChanged &&
    prev.parsedBytes > 0 &&
    prev.size >= prev.indexedSize &&
    prev.size >= prev.parsedBytes &&
    prev.size <= liveSize &&
    prev.prefixSha.length > 0 &&
    sha256Prefix(liveBuf, prev.parsedBytes) === prev.prefixSha;
  try {
    if (canIncrement && prev && liveBuf) {
      seed = {
        firstUserText: prev.firstUser ?? "",
        mode: (prev.mode as AgentMode | null) ?? undefined,
        model: prev.model ?? undefined,
        messageCount: prev.messageCount,
        lastStatus: prev.lastStatus,
        goalId: prev.goalId ?? null,
        goalStatus: prev.goalStatus ?? null,
        bodyParts: prev.body ? [prev.body] : [],
        bodyChars: prev.body.length,
      };
      const deltaBuf = liveBuf.subarray(prev.parsedBytes);
      const deltaText = completePrefix(deltaBuf.toString("utf8"));
      foldEvents(parseSessionLines(deltaText.text).events, seed);
      parsedBytes = prev.parsedBytes + deltaText.bytes;
      prefixSha = parsedBytes === prev.parsedBytes ? prev.prefixSha : sha256Prefix(liveBuf, parsedBytes);
    } else if (liveBuf) {
      foldEvents(loadSessionEventsWithOwnTextSync(dir, id, liveBuf.toString("utf8")), seed);
      parsedBytes = completeBytesInBuffer(liveBuf);
      if (parsedBytes > 0) prefixSha = sha256Prefix(liveBuf, parsedBytes);
    } else {
      foldEvents(loadSessionEventsSync(dir, id), seed);
      parsedBytes = 0;
    }
  } catch {
    /* unreadable → treated as untitled below */
  }
  const side = sidecars(dir, id, seed.firstUserText);
  return {
    title: side.title,
    cwd: side.cwd,
    mode: seed.mode ?? null,
    model: seed.model ?? null,
    messageCount: seed.messageCount,
    firstUser: seed.firstUserText ? seed.firstUserText.slice(0, 2000) : null,
    pinned: side.pinned,
    archived: side.archived,
    parentId,
    lastStatus: seed.lastStatus,
    goalId: seed.goalId ?? null,
    goalStatus: seed.goalStatus ?? null,
    body: seed.bodyParts.join("\n"),
    parsedBytes,
    prefixSha,
  };
}

export function ftsBody(title: string, cwd: string, firstUser: string | null, body: string): string {
  return [title, cwd, firstUser ?? "", body].filter(Boolean).join("\n");
}

/** Escape a user query for FTS5 MATCH (trigram treats it as a phrase). */
export function escapeFtsQuery(q: string): string {
  // Wrap as a phrase; escape embedded double-quotes.
  return `"${q.replace(/"/g, '""')}"`;
}
