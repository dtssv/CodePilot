// JSONL read pipeline: cold-storage thaw, torn-tail repair, recursive
// fork-prefix loading and image rehydration around the pure merge kernel
// (forkMerge.ts — line parsing, prefix composition, migration and leaf
// selection live there, shared with the synchronous metadata walker).
// Produces a disk image — the migrated full log plus the inherited-prefix
// metadata — without any session rehydration semantics. View selection for
// fork prefixes is injected by the caller: the projection of events into a
// live transcript is a session-layer concern, but the recursive composition
// of inherited prefix fragments is format knowledge owned here.

import { appendFile, readFile, truncate } from "node:fs/promises";
import type { Event } from "@codepilot/contracts/events.js";
import type { ForkOrigin } from "@codepilot/contracts/session.js";
import { readColdSessionText, thawSession } from "./compression.js";
import { type AssembledChain, assembleForkChain, type ChainLink, type ParsedSessionLines, parseSessionLines } from "./forkMerge.js";
import type { StoreReadHost } from "./hostTypes.js";
import { eventHasOffloadedImages, rehydrateEventImages } from "./images.js";
import { migrateSessionEvents, SESSION_FORMAT_VERSION } from "./migrate.js";
import { persistMigratedSessionFile } from "./migrateFile.js";
import { leafSidecarPath, sessionPath } from "./paths.js";
import { type BranchTree, buildBranchPathFromTree, buildBranchTree } from "./treePath.js";

type SessionDiskImage = {
  events: Event[];
  forkedFrom?: ForkOrigin | undefined;
  inheritedCount: number;
  leafNodeId?: string | undefined;
  /** Lines that were not parseable JSON objects with a string `type` —
   * corruption evidence beyond the torn tail. Surfacing the count (rather
   * than silently dropping) makes projection integrity auditable. */
  corruptLines: number;
  /** False when an event's schemaVersion goes backward within the file —
   * impossible for a single-version writer, evidence of hand-editing or
   * cross-version concatenation. */
  schemaVersionMonotonic: boolean;
  /** Branch graph of the assembled log, reusable by resume rehydration. */
  branchTree: BranchTree;
};

/** Lenient read of a session file whether live (`.jsonl`) or cold
 * (`.jsonl.br`); null when neither exists. Used for ancestors in a fork
 * chain and for host-independent reads — never thaws, never repairs. */
async function readLiveOrColdText(id: string): Promise<string | null> {
  const plain = await readFile(sessionPath(id), "utf-8").catch(() => null);
  return plain ?? (await readColdSessionText(id));
}

async function readLeafSidecar(id: string): Promise<string> {
  return (await readFile(leafSidecarPath(id), "utf-8").catch(() => "")).trim();
}

/** Walk the fork chain upward from `id`, collecting parsed links root-first
 * (own session last). `ownText` — when the caller already holds the session
 * file contents (post thaw/repair) — is used instead of re-reading the own
 * file. The walk stops at the first missing ancestor or non-forking header;
 * cycles and depth are capped by the seen set. */
async function readChainLinks(id: string, ownText?: string, ownParsedInput?: ParsedSessionLines): Promise<ChainLink[]> {
  const ownRaw = ownText ?? (await readLiveOrColdText(id)) ?? "";
  const ownParsed = ownParsedInput ?? parseSessionLines(ownRaw);
  const links: ChainLink[] = [{ id, rawText: ownRaw, parsed: ownParsed, leaf: await readLeafSidecar(id) }];
  const seen = new Set<string>([id]);
  let origin = ownParsed.forkOrigin;
  while (origin && !seen.has(origin.sessionId) && seen.size <= 32) {
    seen.add(origin.sessionId);
    const text = await readLiveOrColdText(origin.sessionId);
    if (text == null) break;
    const parsed = parseSessionLines(text);
    links.unshift({
      id: origin.sessionId,
      rawText: text,
      parsed,
      leaf: await readLeafSidecar(origin.sessionId),
    });
    origin = parsed.forkOrigin;
  }
  return links;
}

/**
 * Repair a torn JSONL tail left by a crash mid-append. `text` is the full
 * file contents already read by loadFromDisk. If the file is non-empty and its
 * final line is a torn (incomplete) JSON fragment — the file does NOT end in a
 * newline AND that trailing fragment does not parse as JSON — truncate the
 * file back to the last complete newline boundary. This keeps the log
 * self-consistent and, critically, prevents the next append from concatenating
 * a new line onto the fragment (appendFile does not insert a separator). A
 * file that already ends in a newline, is empty, or whose trailing fragment
 * happens to be valid JSON is left untouched. Best-effort and write-open only.
 */
async function repairTornTail(host: StoreReadHost, path: string, text: string): Promise<boolean> {
  if (text.length === 0) return false;
  // A trailing newline means the last record was fully flushed — nothing torn.
  if (text.endsWith("\n")) return false;
  const lastNl = text.lastIndexOf("\n");
  // The bytes after the final newline (or the whole file, if there is none)
  // are the un-terminated trailing fragment.
  const tail = text.slice(lastNl + 1);
  if (tail.trim().length === 0) return false;
  try {
    JSON.parse(tail);
    // The fragment is valid JSON that merely lacks a trailing newline. Don't
    // drop a good record — restore the missing separator so the next append
    // starts on its own line.
    await appendFile(path, "\n", "utf-8");
    return true;
  } catch {
    /* genuinely torn — fall through to truncate */
  }
  // Truncate to the last complete record. lastNl < 0 means the file is a
  // single torn line with no prior complete record → truncate to empty.
  const keep = lastNl >= 0 ? lastNl + 1 : 0;
  await truncate(path, keep);
  host.setTornTailRepairs(host.tornTailRepairs + 1);
  return true;
}

function imageFromAssembly(assembled: AssembledChain, events: Event[]): SessionDiskImage {
  return {
    events,
    ...(assembled.forkedFrom ? { forkedFrom: assembled.forkedFrom } : {}),
    inheritedCount: assembled.inheritedCount,
    ...(assembled.leafNodeId !== undefined ? { leafNodeId: assembled.leafNodeId } : {}),
    corruptLines: assembled.corruptLines,
    schemaVersionMonotonic: assembled.schemaVersionMonotonic,
    branchTree: assembled.branchTree,
  };
}

export async function readSessionDiskImage(host: StoreReadHost, projectForkView: (events: Event[]) => Event[]): Promise<SessionDiskImage | null> {
  try {
    const path = sessionPath(host.id);
    // Cold-storage: a session compressed by housekeeping has only a `.jsonl.br`.
    // A write-open session is thawed back to plaintext first (it is about to
    // append); a read-only open reads the compressed text directly without
    // materializing the plaintext. Both are no-ops for a normal live session.
    let text: string;
    if (!host.readOnly) {
      await thawSession(host.id).catch(() => undefined);
      text = await readFile(path, "utf-8");
    } else {
      try {
        text = await readFile(path, "utf-8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        const cold = await readColdSessionText(host.id);
        if (cold === null) throw err;
        text = cold;
      }
    }
    // Physical integrity: if the process crashed mid-append, the final line
    // can be a torn (incomplete) JSON fragment with no trailing newline. We
    // skip it when parsing (in the kernel), but a torn tail also poisons the
    // NEXT append — repair on write-open by truncating to the last complete
    // `\n` boundary so appendFile doesn't concatenate onto a partial line.
    let ownParsed: ParsedSessionLines | undefined;
    if (!host.readOnly) {
      const repaired = await repairTornTail(host, path, text).catch(() => false);
      // Only re-read when repair actually changed the file (or its trailing
      // separator); the normal newline-terminated path reuses the first read.
      let reparsed = repaired;
      if (repaired) text = await readFile(path, "utf-8");
      ownParsed = parseSessionLines(text);
      if (ownParsed.formatVersion < SESSION_FORMAT_VERSION) {
        const migratedOwn = migrateSessionEvents(ownParsed.events, ownParsed.formatVersion, SESSION_FORMAT_VERSION).events;
        await persistMigratedSessionFile(path, ownParsed.formatVersion, migratedOwn, ownParsed.forkOrigin);
        text = await readFile(path, "utf-8");
        reparsed = true;
      }
      if (reparsed) ownParsed = parseSessionLines(text);
    }
    const links = await readChainLinks(host.id, text, ownParsed);
    const assembled = assembleForkChain(links, projectForkView);
    // Rehydrate offloaded images only where present — awaiting every event
    // (most have none) forced one microtask round-trip per line, which on
    // multi-hundred-line sessions dominated resume latency for no work.
    const events = assembled.events;
    let branchTree = assembled.branchTree;
    if (events.some(eventHasOffloadedImages)) {
      let changed = false;
      for (let i = 0; i < events.length; i++) {
        if (eventHasOffloadedImages(events[i]!)) {
          events[i] = await rehydrateEventImages(host, events[i]!);
          changed = true;
        }
      }
      // The graph holds event references; rebuild it after replacing
      // rehydrated events so branch-path consumers see the hydrated payloads.
      if (changed) branchTree = buildBranchTree(events);
    }
    return imageFromAssembly({ ...assembled, branchTree }, events);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return null;
  }
}

/** Host-independent read of a session's visible branch: the same merge
 * kernel as the session-resume pipeline (fork-prefix composition with
 * cutoffs, migration, leaf selection), then branch-filtered — the shape
 * metadata consumers (search, replay, export, titles) expect. Read-only:
 * never thaws, never repairs. `projectForkView` defaults to identity, which
 * keeps ancestors' full logs; pass the session layer's live-transcript
 * projection when the model-facing view is required. Null when the session
 * file exists neither live nor cold. */
export async function readMergedSessionEvents(
  id: string,
  projectForkView: (events: Event[]) => Event[] = (events) => events,
): Promise<SessionDiskImage | null> {
  const ownText = await readLiveOrColdText(id);
  if (ownText == null) return null;
  const links = await readChainLinks(id, ownText);
  const assembled = assembleForkChain(links, projectForkView);
  const visible = buildBranchPathFromTree(assembled.events, assembled.branchTree, assembled.leafNodeId);
  return imageFromAssembly(assembled, visible);
}
