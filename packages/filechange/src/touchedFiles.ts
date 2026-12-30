// Authoritative touched-files accounting shared by the server (full-event
// extraction at resume time) and the web client (live rows on top of the
// resume baseline). The logic lives here exactly once: a path can be mutated
// repeatedly in one run, and naive summing inflates the stat — a full write
// already describes the whole file, so per-path accumulation is order-aware.

import type { Event } from "@codepilot/contracts/events.js";
import { pathsFromPatchHeaders } from "@codepilot/platform/patchPaths.js";
import { FILE_MUTATION_TOOLS, readFilesWrittenManifest } from "@codepilot/contracts/fileWrites.js";
import { fileChangeFromManifest, fileChangeFromToolCall, type FileChange } from "./fileChange.js";

export interface TouchedFile {
  path: string;
  kind: "written" | "edited";
  /** How many successful mutations touched it. */
  edits: number;
  /** Lines this run put in the file (whole-file count when a full write is
   * known, otherwise the accumulated edit blocks). */
  added: number;
  removed: number;
  lastAt: number;
}

/** Touched file plus the "whole content is known" flag (internal only). */
export type Accumulator = TouchedFile & { wholeFile: boolean };

/** Canonicalize a touched-file path into a stable map key + display path.
 * Tool inputs and workspace snapshots can spell the same file differently
 * (Windows backslashes, `./`, absolute vs relative, drive-letter case); one
 * canonical key keeps the ledger deduplicated and displays workspace-relative
 * posix paths. */
export function canonicalTouchedPath(rawPath: string, cwd?: string): { key: string; path: string } {
  const slash = (p: string): string => p.trim().replace(/\\/g, "/");
  const collapse = (input: string): string => {
    let p = slash(input);
    let root = "";
    if (/^[A-Za-z]:\//.test(p)) {
      root = `${p[0]!.toUpperCase()}:/`;
      p = p.slice(3);
    } else if (p.startsWith("//")) {
      root = "//";
      p = p.slice(2).replace(/\/+/g, "/");
    } else if (p.startsWith("/")) {
      root = "/";
      p = p.slice(1).replace(/\/+/g, "/");
    } else {
      p = p.replace(/\/+/g, "/");
    }
    const out: string[] = [];
    for (const seg of p.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
        else if (!root) out.push("..");
      } else out.push(seg);
    }
    return root + out.join("/");
  };
  const isAbs = (p: string): boolean => p.startsWith("/") || /^[A-Za-z]:\//.test(p) || p.startsWith("//");
  const raw = slash(rawPath);
  if (!raw) return { key: "", path: "" };
  const root = cwd ? collapse(cwd) : "";
  const win = /^[A-Za-z]:\//.test(root) || root.startsWith("//");
  const abs = root
    ? isAbs(raw)
      ? collapse(raw)
      : collapse(`${root.replace(/\/+$/, "")}/${raw}`)
    : collapse(raw);
  const rootNoSlash = root.replace(/\/+$/, "");
  const under =
    root !== "" &&
    (win
      ? abs.toLowerCase() === root.toLowerCase() || abs.toLowerCase().startsWith(`${rootNoSlash.toLowerCase()}/`)
      : abs === root || abs.startsWith(`${rootNoSlash}/`));
  const display = under ? abs.slice(rootNoSlash.length).replace(/^\/+/, "") : abs;
  const key = win ? abs.toLowerCase() : abs;
  return { key: key || display, path: display || "." };
}

/** `write_file` with `append: true` adds lines instead of defining the body. */
function isAppendWrite(input: unknown): boolean {
  return typeof input === "object" && input !== null && (input as Record<string, unknown>).append === true;
}

/** Paths a mutation input touches — apply_patch may touch many files through
 * its headers; everything else carries a single `path`. Mirrors the expansion
 * the row-based consumer applies, kept here so server and client split
 * composite changes identically. */
export function mutationInputPaths(input: unknown): string[] {
  if (input === undefined || input === null || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath", "notebook_path"]) {
    const v = o[key];
    if (typeof v === "string" && v.trim() !== "") return [v.trim()];
  }
  if (typeof o.patch === "string") return pathsFromPatchHeaders(o.patch);
  return [];
}

/** One mutation observation in execution order — the shared accumulator's
 * input. Rows (client) and raw events (server) both adapt into this shape. */
export interface TouchedFileMutation {
  change: FileChange;
  input: unknown;
  at: number;
}

/** Apply a batch of mutations in order onto an existing per-path map. The map
 * is exposed (not hidden inside a one-shot helper) because the client seeds it
 * with the authoritative resume baseline and then keeps feeding live rows —
 * the merge is just continued accumulation. */
export function accumulateTouchedFiles(
  byPath: Map<string, Accumulator>,
  mutations: Iterable<TouchedFileMutation>,
  opts?: { cwd?: string | undefined },
): void {
  const cache = new Map<string, { key: string; path: string }>();
  const canon = (raw: string): { key: string; path: string } => {
    const hit = cache.get(raw);
    if (hit) return hit;
    const next = canonicalTouchedPath(raw, opts?.cwd);
    cache.set(raw, next);
    return next;
  };
  for (const m of mutations) {
    const c = m.change;
    const expansion: Array<{
      path: string;
      added: number;
      removed: number;
      wholeFile: boolean;
    }> =
      c.files ??
      (() => {
        const paths = mutationInputPaths(m.input);
        const list = paths.length > 0 ? paths : [c.path];
        const perFileAdded = list.length > 0 ? Math.round(c.added / list.length) : c.added;
        const perFileRemoved = list.length > 0 ? Math.round(c.removed / list.length) : c.removed;
        const wholeFile = c.operation === "write" && !isAppendWrite(m.input);
        return list.map((path) => ({
          path,
          added: perFileAdded,
          removed: perFileRemoved,
          wholeFile,
        }));
      })();
    for (const { path: rawPath, added: fileAdded, removed: fileRemoved, wholeFile } of expansion) {
      const { key, path } = canon(rawPath);
      if (!key) continue;
      const netDelta = fileAdded - fileRemoved;
      const prev = byPath.get(key);
      const acc: Accumulator = prev ?? {
        path,
        kind: wholeFile ? "written" : "edited",
        edits: 0,
        added: 0,
        removed: 0,
        lastAt: 0,
        wholeFile: false,
      };
      acc.path = path;
      acc.edits += 1;
      acc.lastAt = m.at;
      if (wholeFile) {
        acc.kind = "written";
        acc.wholeFile = true;
        acc.added = fileAdded;
        acc.removed = 0;
      } else if (acc.wholeFile) {
        acc.added = Math.max(0, acc.added + netDelta);
      } else {
        acc.added += fileAdded;
        acc.removed += fileRemoved;
      }
      if (!prev) byPath.set(key, acc);
    }
  }
}

/** Add snapshot-detected paths that the tool ledger has not already named.
 * Tool mutations keep their own line counts; a shell or script edit that never
 * went through a file tool still appears. */
export function applyWorkspaceFiles(
  byPath: Map<string, Accumulator>,
  files: ReadonlyArray<{
    path: string;
    status: "added" | "modified" | "deleted";
    added: number;
    removed: number;
  }>,
  at: number,
  opts?: { cwd?: string | undefined },
): void {
  for (const file of files) {
    if (!file.path) continue;
    const { key, path } = canonicalTouchedPath(file.path, opts?.cwd);
    if (!key || byPath.has(key)) continue;
    byPath.set(key, {
      path,
      kind: file.status === "added" ? "written" : "edited",
      edits: 1,
      added: file.added,
      removed: file.removed,
      lastAt: at,
      wholeFile: file.status === "added",
    });
  }
}

/** Final sorted projection, most recent first. */
export function touchedFilesSorted(byPath: Map<string, Accumulator>): TouchedFile[] {
  return [...byPath.values()]
    .sort((a, b) => b.lastAt - a.lastAt)
    .map(({ path, kind, edits, added, removed, lastAt }) => ({
      path,
      kind,
      edits,
      added,
      removed,
      lastAt,
    }));
}

/** Seed a fresh accumulator map from the authoritative baseline list the
 * server ships at resume — live rows then continue accumulating on top of it.
 * Baseline entries reconstruct the accumulator state exactly (wholeFile rides
 * along on the wire for this reason). */
export function seedTouchedFiles(
  baseline: readonly (TouchedFile & { wholeFile?: boolean })[],
  opts?: { cwd?: string | undefined },
): Map<string, Accumulator> {
  const byPath = new Map<string, Accumulator>();
  for (const f of baseline) {
    const { key, path } = canonicalTouchedPath(f.path, opts?.cwd);
    if (!key) continue;
    const wholeFile = f.wholeFile === true || f.kind === "written";
    const prev = byPath.get(key);
    if (!prev) {
      byPath.set(key, {
        path,
        kind: f.kind,
        edits: f.edits,
        added: f.added,
        removed: f.removed,
        lastAt: f.lastAt,
        wholeFile,
      });
      continue;
    }
    // Older servers may have emitted two entries for the same file under
    // different spellings; merge them into the canonical ledger.
    if (prev.wholeFile || wholeFile) {
      const whole = prev.wholeFile ? prev : f;
      const edit = prev.wholeFile ? f : prev;
      prev.added = Math.max(0, whole.added + edit.added - edit.removed);
      prev.removed = Math.max(prev.removed, edit.removed);
      prev.kind = "written";
      prev.wholeFile = true;
    } else {
      prev.added += f.added;
      prev.removed += f.removed;
    }
    prev.edits += f.edits;
    prev.lastAt = Math.max(prev.lastAt, f.lastAt);
    prev.path = path;
  }
  return byPath;
}

/** Mutations carried by ONE event, in execution order — shared by the
 * server full-log pass and the client's incremental reducer accumulation,
 * so both count exactly the same writes. `errored` holds tool-call ids whose
 * result reports failure; callers accumulate it across the stream. */
export function mutationsFromEvent(e: Event, ordinal: number, errored?: ReadonlySet<string>): TouchedFileMutation[] {
  if (e.type === "tool_result" && e.name === "code_mode") {
    const entries = readFilesWrittenManifest((e as { structuredContent?: unknown }).structuredContent);
    if (entries.length === 0) return [];
    const change = fileChangeFromManifest(entries);
    return change ? [{ change, input: null, at: ordinal }] : [];
  }
  if (e.type !== "tool_call") return [];
  if (!FILE_MUTATION_TOOLS.has(e.name)) return [];
  const id = (e as { id?: string }).id;
  if (id !== undefined && errored?.has(id)) return [];
  const input = (e as { input?: unknown }).input;
  const change = fileChangeFromToolCall(e.name, input);
  return change ? [{ change, input, at: ordinal }] : [];
}

/** Error-pairing scan: collect ids of mutation calls whose results failed.
 * Needed once per stream by both consumers of {@link mutationsFromEvent}. */
export function erroredToolCallIds(events: readonly Event[]): Set<string> {
  const errored = new Set<string>();
  for (const e of events) {
    if (e.type !== "tool_result") continue;
    const id = (e as { toolCallId?: string }).toolCallId ?? (e as { id?: string }).id;
    if (typeof id !== "string") continue;
    const err = (e as { error?: unknown }).error ?? ((e as { status?: string }).status === "error" ? true : undefined);
    if (err) errored.add(id);
  }
  return errored;
}

/**
 * Server-side extraction over the full event log: the authoritative file
 * ledger of the whole session, computed once at resume where the events are
 * already in memory. Mutations whose tool_result reports an error are
 * excluded — failed writes never touch the file, and the row-based client
 * applies the same filter.
 */
export function touchedFilesFromEvents(events: readonly Event[], cwd?: string): TouchedFile[] {
  const errored = erroredToolCallIds(events);
  const byPath = new Map<string, Accumulator>();
  const opts = cwd ? { cwd } : undefined;
  let ordinal = 0;
  for (const e of events) {
    ordinal += 1;
    accumulateTouchedFiles(byPath, mutationsFromEvent(e, ordinal, errored), opts);
    if (e.type === "workspace_files") applyWorkspaceFiles(byPath, e.files, ordinal, opts);
  }
  return touchedFilesSorted(byPath).map((f) => ({
    ...f,
    // wholeFile rides the wire: seeding needs it to continue accumulation
    // with correct write-reset semantics on live rows.
    wholeFile: (byPath.get(f.path)?.wholeFile ?? false) || undefined,
  }));
}
