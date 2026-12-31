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
import { type BranchTree, buildBranchPath, buildBranchTree, selectBranchLeafFromTree } from "./treePath.js";

export type ParsedSessionLines = {
  events: Event[];
  formatVersion: number;
  forkOrigin?: ForkOrigin | undefined;
  /** Lines that were not parseable JSON objects with a string `type` —
   * corruption evidence beyond the torn tail. Surfacing the count (rather
   * than silently dropping) makes projection integrity auditable. */
  corruptLines: number;
  /** False when an event's schemaVersion goes backward within the file —
   * impossible for a single-version writer, evidence of hand-editing or
   * cross-version concatenation. */
  schemaVersionMonotonic: boolean;
};

/** Prefix of `text` covering the first `byteOffset` UTF-8 bytes. */
export function sliceUtf8Prefix(text: string, byteOffset: number): string {
  const buf = Buffer.from(text, "utf8");
  const n = Math.max(0, Math.min(byteOffset, buf.length));
  return buf.subarray(0, n).toString("utf8");
}

/** Parse one session file's JSONL text: strip the format header, keep events
 * in file order, count corruption evidence. Pure — no repair, no migration. */
export function parseSessionLines(text: string): ParsedSessionLines {
  let formatVersion = 0;
  let forkOrigin: ForkOrigin | undefined;
  const events: Event[] = [];
  let corruptLines = 0;
  let schemaVersionMonotonic = true;
  let lastSchemaVersion = -1;
  let pendingGap = 0;
  const noteGap = (): void => {
    pendingGap += 1;
  };
  const flushGap = (): void => {
    if (pendingGap === 0) return;
    events.push({ type: "log_gap", corruptLines: pendingGap } as Event);
    pendingGap = 0;
  };
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      corruptLines += 1;
      noteGap();
      continue;
    }
    const headerVersion = parseSessionFormatHeader(parsed);
    if (headerVersion !== null) {
      formatVersion = headerVersion;
      forkOrigin = parseSessionForkOrigin(parsed);
      continue;
    }
    if (typeof (parsed as { type?: unknown | undefined }).type !== "string") {
      corruptLines += 1;
      noteGap();
      continue;
    }
    const sv = (parsed as { schemaVersion?: number | undefined }).schemaVersion;
    if (typeof sv === "number") {
      if (sv < lastSchemaVersion) schemaVersionMonotonic = false;
      lastSchemaVersion = Math.max(lastSchemaVersion, sv);
    }
    flushGap();
    events.push(parsed as Event);
  }
  flushGap();
  return {
    events,
    formatVersion,
    forkOrigin,
    corruptLines,
    schemaVersionMonotonic,
  };
}

/** One session file in a fork chain, already read and parsed by the caller's
 * IO adapter. `leaf` is the raw leaf-sidecar content ("" when absent). */
export type ChainLink = {
  id: string;
  /** Raw JSONL text of this file. Required to honour a physical fork cut. */
  rawText?: string | undefined;
  parsed: ParsedSessionLines;
  leaf: string;
};

export type AssembledChain = {
  /** Full merged log — inherited prefix first, then the session's own events —
   * migrated to the current format version. NOT branch-filtered: callers
   * choose between the raw log (session resume) and the visible branch. */
  events: Event[];
  leafNodeId?: string | undefined;
  forkedFrom?: ForkOrigin | undefined;
  /** Events contributed by ancestors (before branch filtering). */
  inheritedCount: number;
  corruptLines: number;
  schemaVersionMonotonic: boolean;
  /** Branch graph of the merged log, reused by resume/read consumers. */
  branchTree: BranchTree;
};

/** Compose a root-first chain of session files into one merged log. At every
 * ancestor boundary the child link's fork origin decides how much of the
 * assembled-so-far prefix passes downward: branch-select with the ancestor's
 * own leaf, project the fork view unless the origin asks for full history,
 * then cut at the recorded event index. Migration runs once over the final
 * merge, keyed by the own session's format version. Throws on versions newer
 * than this binary — callers decide whether that is fatal (resume) or
 * fail-soft (indexing). */
export function assembleForkChain(links: ChainLink[], projectForkView: (events: Event[]) => Event[]): AssembledChain {
  let acc: Event[] = [];
  for (let i = 0; i < links.length; i++) {
    const link = links[i]!;
    const childOrigin = i < links.length - 1 ? links[i + 1]!.parsed.forkOrigin : undefined;
    const ownEvents =
      childOrigin?.atByteOffset !== undefined && link.rawText !== undefined
        ? parseSessionLines(sliceUtf8Prefix(link.rawText, childOrigin.atByteOffset)).events
        : link.parsed.events;
    acc = [...acc, ...ownEvents];
    if (childOrigin) {
      if (childOrigin.atByteOffset !== undefined) {
        // Physical cut first: the parent prefix is frozen in the child header,
        // then the same projection the model view uses. Later parent writes
        // sit past the recorded offset and never enter this prefix.
        const beforeProject = acc;
        acc = childOrigin.fullHistory ? acc : remapLegacyParents(beforeProject, projectForkView(acc));
        // A point fork still names the exclusive index inside that frozen
        // prefix. Nested children often store no events of their own, so the
        // parent-file byte cut alone cannot express a cut inside inherited history.
        if (childOrigin.atEventIndex !== undefined) acc = acc.slice(0, childOrigin.atEventIndex);
      } else {
        const parentTree = buildBranchTree(acc);
        const selected = buildBranchPath(acc, selectBranchLeafFromTree(acc, parentTree, link.leaf || undefined));
        const source = childOrigin.fullHistory ? selected : remapLegacyParents(selected, projectForkView(selected));
        acc = childOrigin.atEventIndex === undefined ? source : source.slice(0, childOrigin.atEventIndex);
      }
    }
  }
  const own = links[links.length - 1]!;
  const inheritedCount = acc.length - own.parsed.events.length;
  const migrated = migrateSessionEvents(acc, own.parsed.formatVersion, SESSION_FORMAT_VERSION).events;
  const branchTree = buildBranchTree(migrated);
  const leafNodeId = selectBranchLeafFromTree(migrated, branchTree, own.leaf || undefined);
  return {
    events: migrated,
    ...(leafNodeId !== undefined ? { leafNodeId } : {}),
    ...(own.parsed.forkOrigin ? { forkedFrom: own.parsed.forkOrigin } : {}),
    inheritedCount,
    corruptLines: own.parsed.corruptLines,
    schemaVersionMonotonic: links.every((l) => l.parsed.schemaVersionMonotonic),
    branchTree,
  };
}

/** Live projection drops a prefix of the parent log, so `legacy:<fileIndex>`
 * parents stamped at append time do not name the same event. Rewrite those
 * pointers onto the projected index (or the nearest kept ancestor). */
function remapLegacyParents(before: readonly Event[], projected: Event[]): Event[] {
  const kept = new Map<Event, number>();
  projected.forEach((event, index) => {
    kept.set(event, index);
  });
  const nodeKey = (event: Event, index: number): string => (typeof event.nodeId === "string" && event.nodeId.length > 0 ? event.nodeId : `legacy:${index}`);

  return projected.map((event) => {
    const treeParent = (event as { treeParent?: string | null | undefined }).treeParent;
    if (typeof treeParent !== "string" || !treeParent.startsWith("legacy:")) return event;
    const oldIndex = Number(treeParent.slice("legacy:".length));
    if (!Number.isInteger(oldIndex) || oldIndex < 0 || oldIndex >= before.length) return event;
    let cursor = oldIndex;
    while (cursor >= 0 && !kept.has(before[cursor]!)) cursor -= 1;
    if (cursor < 0) {
      const copy = { ...event } as Event & { treeParent?: string | undefined };
      delete copy.treeParent;
      return copy;
    }
    const parent = before[cursor]!;
    const nextParent = nodeKey(parent, kept.get(parent)!);
    if (nextParent === treeParent) return event;
    return { ...event, treeParent: nextParent };
  });
}
