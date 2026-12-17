// Pure fork-chain assembly for the JSONL session format: line parsing,
// recursive prefix composition, migration and branch-leaf selection — every
// piece of merge semantics in exactly one place, with no IO. The async
// pipeline (read.ts) and the synchronous metadata walker (forkChain.ts) are
// both thin IO adapters over this kernel, so a format fix cannot drift
// between a fast path and a slow path again.

import type { Event } from "@codepilot/contracts/events.js";
import type { ForkOrigin } from "@codepilot/contracts/session.js";
import { parseSessionForkOrigin, parseSessionFormatHeader } from "./format.js";
import { migrateSessionEvents, SESSION_FORMAT_VERSION } from "./migrate.js";
import { buildBranchPath, selectBranchLeaf } from "./treePath.js";

type ParsedSessionLines = {
  events: Event[];
  formatVersion: number;
  forkOrigin?: ForkOrigin;
  /** Lines that were not parseable JSON objects with a string `type` —
   * corruption evidence beyond the torn tail. Surfacing the count (rather
   * than silently dropping) makes projection integrity auditable. */
  corruptLines: number;
  /** False when an event's schemaVersion goes backward within the file —
   * impossible for a single-version writer, evidence of hand-editing or
   * cross-version concatenation. */
  schemaVersionMonotonic: boolean;
};

/** Parse one session file's JSONL text: strip the format header, keep events
 * in file order, count corruption evidence. Pure — no repair, no migration. */
export function parseSessionLines(text: string): ParsedSessionLines {
  let formatVersion = 0;
  let forkOrigin: ForkOrigin | undefined;
  const events: Event[] = [];
  let corruptLines = 0;
  let schemaVersionMonotonic = true;
  let lastSchemaVersion = -1;
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      corruptLines += 1;
      continue;
    }
    const headerVersion = parseSessionFormatHeader(parsed);
    if (headerVersion !== null) {
      formatVersion = headerVersion;
      forkOrigin = parseSessionForkOrigin(parsed);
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
    events.push(parsed as Event);
  }
  return { events, formatVersion, forkOrigin, corruptLines, schemaVersionMonotonic };
}

/** One session file in a fork chain, already read and parsed by the caller's
 * IO adapter. `leaf` is the raw leaf-sidecar content ("" when absent). */
export type ChainLink = {
  id: string;
  parsed: ParsedSessionLines;
  leaf: string;
};

export type AssembledChain = {
  /** Full merged log — inherited prefix first, then the session's own events —
   * migrated to the current format version. NOT branch-filtered: callers
   * choose between the raw log (session resume) and the visible branch. */
  events: Event[];
  leafNodeId?: string;
  forkedFrom?: ForkOrigin;
  /** Events contributed by ancestors (before branch filtering). */
  inheritedCount: number;
  corruptLines: number;
  schemaVersionMonotonic: boolean;
};

/** Compose a root-first chain of session files into one merged log. At every
 * ancestor boundary the child link's fork origin decides how much of the
 * assembled-so-far prefix passes downward: branch-select with the ancestor's
 * own leaf, project the fork view unless the origin asks for full history,
 * then cut at the recorded event index. Migration runs once over the final
 * merge, keyed by the own session's format version. Throws on versions newer
 * than this binary — callers decide whether that is fatal (resume) or
 * fail-soft (indexing). */
export function assembleForkChain(
  links: ChainLink[],
  projectForkView: (events: Event[]) => Event[],
): AssembledChain {
  let acc: Event[] = [];
  for (let i = 0; i < links.length; i++) {
    acc = [...acc, ...links[i]!.parsed.events];
    if (i < links.length - 1) {
      const childOrigin = links[i + 1]!.parsed.forkOrigin;
      if (childOrigin) {
        const selected = buildBranchPath(acc, selectBranchLeaf(acc, links[i]!.leaf || undefined));
        const source = childOrigin.fullHistory ? selected : projectForkView(selected);
        acc = childOrigin.atEventIndex === undefined ? source : source.slice(0, childOrigin.atEventIndex);
      }
    }
  }
  const own = links[links.length - 1]!;
  const inheritedCount = acc.length - own.parsed.events.length;
  const migrated = migrateSessionEvents(acc, own.parsed.formatVersion, SESSION_FORMAT_VERSION).events;
  const leafNodeId = selectBranchLeaf(migrated, own.leaf || undefined);
  return {
    events: migrated,
    ...(leafNodeId !== undefined ? { leafNodeId } : {}),
    ...(own.parsed.forkOrigin ? { forkedFrom: own.parsed.forkOrigin } : {}),
    inheritedCount,
    corruptLines: own.parsed.corruptLines,
    schemaVersionMonotonic: links.every((l) => l.parsed.schemaVersionMonotonic),
  };
}
