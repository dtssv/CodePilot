// JSONL read pipeline: cold-storage thaw, torn-tail repair, format-header
// parsing, recursive fork-prefix loading and migration. Produces a disk
// image — the migrated full log plus the inherited-prefix metadata — without
// any session rehydration semantics. View selection for fork prefixes is
// injected by the caller: the projection of events into a live transcript is
// a session-layer concern, but the recursive composition of inherited prefix
// fragments is format knowledge owned here.

import { appendFile, readFile, truncate } from "node:fs/promises";
import type { Event } from "@codepilot/contracts/events.js";
import type { ForkOrigin } from "@codepilot/contracts/session.js";
import { parseSessionForkOrigin, parseSessionFormatHeader } from "./format.js";
import { migrateSessionEvents, SESSION_FORMAT_VERSION } from "./migrate.js";
import { leafSidecarPath, sessionPath } from "./paths.js";
import { readColdSessionText, thawSession } from "./compression.js";
import { buildBranchPath, selectBranchLeaf } from "./treePath.js";
import { rehydrateEventImages, eventHasOffloadedImages } from "./images.js";
import type { StoreReadHost } from "./hostTypes.js";

type SessionDiskImage = {
  events: Event[];
  forkedFrom?: ForkOrigin;
  inheritedCount: number;
  leafNodeId?: string;
  /** Lines that were not parseable JSON objects with a string `type` —
   * corruption evidence beyond the torn tail. Surfacing the count (rather
   * than silently dropping) makes projection integrity auditable. */
  corruptLines: number;
  /** False when an event's schemaVersion goes backward within the file —
   * impossible for a single-version writer, evidence of hand-editing or
   * cross-version concatenation. */
  schemaVersionMonotonic: boolean;
};

/** Read a parent session (recursively resolving its own fork origin) and
 * return the inherited prefix. Keeps only the requested view (live transcript
 * by default, full log with `fullHistory`) up to the exclusive cutoff. */
async function loadForkedPrefix(
  origin: ForkOrigin,
  seen: Set<string>,
  projectForkView: (events: Event[]) => Event[],
): Promise<Event[]> {
  if (seen.has(origin.sessionId) || seen.size > 32) return [];
  seen.add(origin.sessionId);
  const plain = await readFile(sessionPath(origin.sessionId), "utf-8").catch(() => null);
  const text = plain ?? (await readColdSessionText(origin.sessionId));
  if (text == null) return [];
  let fork: ForkOrigin | undefined;
  const events: Event[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as Event;
      if (parseSessionFormatHeader(parsed) !== null) {
        fork = parseSessionForkOrigin(parsed);
        continue;
      }
      events.push(parsed);
    } catch {
      /* skip malformed */
    }
  }
  const base = fork ? [...(await loadForkedPrefix(fork, seen, projectForkView)), ...events] : events;
  const leafRaw = await readFile(leafSidecarPath(origin.sessionId), "utf-8").catch(() => "");
  const selected = buildBranchPath(base, selectBranchLeaf(base, leafRaw.trim() || undefined));
  const source = origin.fullHistory ? selected : projectForkView(selected);
  return origin.atEventIndex === undefined ? source : source.slice(0, origin.atEventIndex);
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
async function repairTornTail(host: StoreReadHost, path: string, text: string): Promise<void> {
  if (text.length === 0) return;
  // A trailing newline means the last record was fully flushed — nothing torn.
  if (text.endsWith("\n")) return;
  const lastNl = text.lastIndexOf("\n");
  // The bytes after the final newline (or the whole file, if there is none)
  // are the un-terminated trailing fragment.
  const tail = text.slice(lastNl + 1);
  if (tail.trim().length === 0) return;
  try {
    JSON.parse(tail);
    // The fragment is valid JSON that merely lacks a trailing newline. Don't
    // drop a good record — restore the missing separator so the next append
    // starts on its own line.
    await appendFile(path, "\n", "utf-8");
    return;
  } catch {
    /* genuinely torn — fall through to truncate */
  }
  // Truncate to the last complete record. lastNl < 0 means the file is a
  // single torn line with no prior complete record → truncate to empty.
  const keep = lastNl >= 0 ? lastNl + 1 : 0;
  await truncate(path, keep);
  host.tornTailRepairs += 1;
}

export async function readSessionDiskImage(
  host: StoreReadHost,
  projectForkView: (events: Event[]) => Event[],
): Promise<SessionDiskImage | null> {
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
    // skip it when parsing (below), but a torn tail also poisons the NEXT
    // Repair a torn tail on write-open: truncate to the last complete `\n`
    // boundary so appendFile doesn't concatenate onto a partial line.
    if (!host.readOnly) {
      await repairTornTail(host, path, text).catch(() => undefined);
    }
    const lines = text.split("\n").filter((l) => l.trim().length > 0);
    // Parse synchronously and only `await` the image rehydration for the few
    // events that actually carry offloaded images. Awaiting every event (most
    // have none) forced one microtask round-trip per line — on multi-hundred-
    // line sessions that dominated resume latency for no work.
    let formatVersion = 0;
    let forkedFrom: ForkOrigin | undefined;
    let inheritedCount = 0;
    const allEvents: Event[] = [];
    let corruptLines = 0;
    let schemaVersionMonotonic = true;
    let lastSchemaVersion = -1;
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Event;
        const headerVersion = parseSessionFormatHeader(parsed);
        if (headerVersion !== null) {
          formatVersion = headerVersion;
          const forkOrigin = parseSessionForkOrigin(parsed);
          if (forkOrigin) {
            forkedFrom = forkOrigin;
            const prefix = await loadForkedPrefix(forkOrigin, new Set([host.id]), projectForkView);
            for (const e of prefix) {
              allEvents.push(
                eventHasOffloadedImages(e) ? await rehydrateEventImages(host, e) : e,
              );
            }
            inheritedCount = allEvents.length;
          }
          continue;
        }
        if (typeof (parsed as { type?: unknown }).type !== "string") {
          corruptLines += 1;
          continue;
        }
        const sv = (parsed as { schemaVersion?: number }).schemaVersion;
        if (typeof sv === "number") {
          if (sv < lastSchemaVersion) schemaVersionMonotonic = false;
          lastSchemaVersion = Math.max(lastSchemaVersion, sv);
        }
        if (eventHasOffloadedImages(parsed)) {
          allEvents.push(await rehydrateEventImages(host, parsed));
        } else {
          allEvents.push(parsed);
        }
      } catch {
        corruptLines += 1;
      }
    }
    const migrated = migrateSessionEvents(
      allEvents,
      formatVersion,
      SESSION_FORMAT_VERSION,
    ).events;
    const leafRaw = await readFile(leafSidecarPath(host.id), "utf-8").catch(() => "");
    const selectedLeaf = selectBranchLeaf(migrated, leafRaw.trim() || undefined);
    return {
      events: migrated,
      ...(forkedFrom ? { forkedFrom } : {}),
      inheritedCount,
      leafNodeId: selectedLeaf,
      corruptLines,
      schemaVersionMonotonic,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return null;
  }
}

