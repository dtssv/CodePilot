// Artifact garbage collection (mark-and-sweep).
//
// Artifacts live in a per-project, content-addressed store shared across
// sessions. MARK: scan session JSONLs for referenced refs; SWEEP: delete
// unreferenced on-disk artifacts. Fail-soft: unreadable sessions keep all.

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { ArtifactStore } from "./artifacts.js";
import { projectStatePath, projectHash, projectsStateRoot } from "@codepilot/platform/projectState.js";
import { SESSIONS_DIR, scanSessionsDir, sessionPath, historyArchivePath } from "@codepilot/session-store/paths.js";
import { loadCwdFromDisk } from "@codepilot/session-store/cwdSidecar.js";
import { readColdSessionText } from "@codepilot/session-store/compression.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";

/** Default candidacy window for unreferenced artifacts. Matches the original
 * write→reference grace window: a sweep running this often loses nothing a
 * live turn can still persist. */
const DEFAULT_ARTIFACT_ORPHAN_TTL_MS = 10 * 60 * 1000;
/** Default cadence for the daemon's recurring artifact sweep. */
const DEFAULT_ARTIFACT_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Default hard capacity ceiling per project artifact store. Spilled tool
 * output is text-dominated; 1 GiB is generous headroom yet bounds the worst
 * case of a long-lived project's accumulation. */
const DEFAULT_ARTIFACT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
/** Tombstones are bookkeeping, not memory: prune after 30 days so the marker
 * set itself cannot grow without bound. */
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const ART_REF_TEXT = /art_[a-f0-9]{16,128}/g;

function addRef(refs: Set<string>, ref: unknown): void {
  if (typeof ref !== "string") return;
  const hash = ArtifactStore.hashOf(ref);
  if (hash) refs.add(`art_${hash}`);
}

function collectRawRefs(text: string, refs: Set<string>): void {
  for (const m of text.matchAll(ART_REF_TEXT)) refs.add(m[0]);
}

/** Collect every artifact ref (normalised to "art_<hash>") referenced anywhere
 * in a single session's JSONL. Fail-soft: a missing/unreadable file or a
 * malformed line contributes nothing. */
export async function collectSessionArtifactRefs(id: string): Promise<Set<string>> {
  const refs = new Set<string>();
  let text: string | null = null;
  try {
    text = await readFile(sessionPath(id), "utf-8");
  } catch {
    // Cold sessions keep only the brotli image; their refs are equally live.
    text = await readColdSessionText(id);
  }
  if (text) {
    collectRawRefs(text, refs);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let e: Event;
      try {
        e = JSON.parse(line) as Event;
      } catch {
        continue; // malformed line — skip
      }
      if (e.type === "tool_result" && e.artifactRef) addRef(refs, e.artifactRef);
      if (e.type === "content_replacement") addRef(refs, e.artifactRef);
      const imgs = (e as { images?: Array<{ ref?: string | undefined }> | undefined }).images;
      if (Array.isArray(imgs)) for (const img of imgs) addRef(refs, img.ref);
    }
  }
  // Compacted turns live in the Markdown archive; refs render there as
  // `read_artifact art_<hash>` hints and stay retrievable on demand.
  try {
    collectRawRefs(await readFile(historyArchivePath(id), "utf-8"), refs);
  } catch {
    /* no archive — nothing extra referenced */
  }
  return refs;
}

/** Session ids whose recorded cwd maps to the SAME project hash as `cwd`.
 * Sessions are stored flat with a `.cwd` sidecar; we match by project hash so
 * every session that shares the project's artifact store is included. A session
 * without a cwd sidecar is conservatively included (it may belong to the
 * project and we must not delete artifacts it might reference). */
export async function sessionIdsInProject(cwd: string): Promise<string[]> {
  const target = projectHash(cwd);
  // Both layouts: flat legacy files in the root plus date-tiered transcripts.
  const ids = [...new Set((await scanSessionsDir(SESSIONS_DIR)).map((e) => e.id))];
  const out: string[] = [];
  for (const id of ids) {
    const sessionCwd = await loadCwdFromDisk(id);
    // No cwd recorded → include conservatively (keep its artifacts referenced).
    if (!sessionCwd || projectHash(sessionCwd) === target) out.push(id);
  }
  return out;
}

interface ArtifactGcResult {
  /** Artifact refs deleted. */
  removed: string[];
  /** Total bytes reclaimed. */
  bytesReclaimed: number;
  /** Artifacts scanned on disk. */
  scanned: number;
  /** Distinct refs still referenced by a live session. */
  referenced: number;
  /** Candidates actually examined this run (bounded by maxArtifacts/deadline). */
  examined: number;
  /** True when the artifact budget ran out before all candidates were examined. */
  truncated: boolean;
  /** Refs capacity-evicted this run (tombstoned, not orphaned). */
  capacityEvicted: string[];
}

interface ArtifactGcOptions {
  dryRun?: boolean | undefined;
  /** Candidacy window for unreferenced artifacts. Default 10 minutes. */
  orphanTtlMs?: number | undefined;
  /** @deprecated alias of orphanTtlMs, kept for existing callers. */
  youthGraceMs?: number | undefined;
  /** Injected clock for tests. */
  now?: number | undefined;
  /** Cap on candidates examined in one run; rotation keeps sweeps fair. */
  maxArtifacts?: number | undefined;
  /** Absolute deadline; the sweep stops starting new work past it. */
  deadlineMs?: number | undefined;
  /** Rotation offset so consecutive bounded sweeps cover different slices. */
  rotationSeed?: number | undefined;
  /** Hard capacity ceiling in bytes for the whole store. When the post-sweep
   * total exceeds it, oldest-mtime artifacts are evicted with a tombstone
   * (referenced or not — capacity is a backstop; youth grace still protects
   * mid-turn writes). Defaults to DEFAULT_ARTIFACT_MAX_TOTAL_BYTES. */
  maxTotalBytes?: number | undefined;
}

/**
 * Mark-and-sweep the artifact store for the project containing `cwd`: deletes
 * only artifacts referenced by no session. Fail-soft (read errors keep the
 * artifact); `dryRun` reports without deleting.
 */
export async function gcProjectArtifacts(cwd: string, opts: ArtifactGcOptions = {}): Promise<ArtifactGcResult> {
  const store = new ArtifactStore(projectStatePath(cwd, "artifacts"));
  const now = opts.now ?? Date.now();
  if (!opts.dryRun) {
    // Bookkeeping hygiene is unconditional: tombstones must prune even when
    // the store itself is empty — the early return below must not skip it.
    await store.pruneTombstones(TOMBSTONE_TTL_MS, now);
  }
  const onDisk = await store.list();
  if (onDisk.length === 0) {
    return {
      removed: [],
      bytesReclaimed: 0,
      scanned: 0,
      referenced: 0,
      examined: 0,
      truncated: false,
      capacityEvicted: [],
    };
  }
  // MARK: union of refs across every session in the project.
  const referenced = new Set<string>();
  for (const id of await sessionIdsInProject(cwd)) {
    for (const ref of await collectSessionArtifactRefs(id)) referenced.add(ref);
  }
  // SWEEP: delete the on-disk artifacts nobody references. Youth protection:
  // the reference lands in a session JSONL after the artifact write, so an
  // unreferenced-but-young file may be mid-publication — sweeping it would
  // delete live data. The grace window covers the write→persistence causal
  // gap; genuine orphans age past it and are swept later.
  const orphanTtlMs = opts.orphanTtlMs ?? opts.youthGraceMs ?? DEFAULT_ARTIFACT_ORPHAN_TTL_MS;
  const removed: string[] = [];
  let bytesReclaimed = 0;
  let examined = 0;
  let truncated = false;
  // Bounded sweeps rotate their starting point so repeated partial runs cover
  // the whole store instead of re-examining the same leading slice forever.
  const ordered = [...onDisk].sort();
  const start = ordered.length > 0 && opts.maxArtifacts ? (opts.rotationSeed ?? 0) % ordered.length : 0;
  for (let i = 0; i < ordered.length; i++) {
    const ref = ordered[(start + i) % ordered.length]!;
    if (referenced.has(ref)) continue;
    if (opts.maxArtifacts && examined >= opts.maxArtifacts) {
      truncated = true;
      break;
    }
    if (opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) {
      truncated = true;
      break;
    }
    examined += 1;
    const mtime = await store.mtimeMs(ref);
    if (orphanTtlMs > 0 && mtime !== null && now - mtime < orphanTtlMs) continue;
    if (opts.dryRun) {
      bytesReclaimed += (await store.size(ref)) ?? 0;
      removed.push(ref);
      continue;
    }
    bytesReclaimed += await store.remove(ref);
    removed.push(ref);
  }
  // Candidates skipped because the budget ran out count as truncation too.
  if (!truncated) {
    const unexamined = ordered.filter((r) => !referenced.has(r)).length - examined;
    if (unexamined > 0) truncated = true;
  }

  // Capacity backstop: bound the store's total bytes regardless of reference
  // status. Eviction is oldest-mtime-first (immutable content-addressed store
  // — write time is the only age signal) and youth-grace-protected so a write
  // whose reference event has not landed yet is never capacity-evicted. Each
  // eviction leaves a tombstone so read_artifact can say "evicted for
  // capacity" instead of the ambiguous "reclaimed or never existed".
  const capacityEvicted: string[] = [];
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_ARTIFACT_MAX_TOTAL_BYTES;
  if (!opts.dryRun && maxTotalBytes > 0) {
    const survivors = await store.list();
    const entries: Array<{ ref: string; size: number; mtime: number }> = [];
    let total = 0;
    for (const ref of survivors) {
      const size = await store.size(ref);
      const mtime = await store.mtimeMs(ref);
      if (size === null || mtime === null) continue;
      entries.push({ ref, size, mtime });
      total += size;
    }
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const entry of entries) {
      if (total <= maxTotalBytes) break;
      if (orphanTtlMs > 0 && now - entry.mtime < orphanTtlMs) continue;
      const reclaimed = await store.evictWithTombstone(entry.ref, "capacity", now);
      total -= reclaimed;
      bytesReclaimed += reclaimed;
      capacityEvicted.push(entry.ref);
    }
  }
  return {
    removed,
    bytesReclaimed,
    scanned: onDisk.length,
    referenced: referenced.size,
    examined,
    truncated,
    capacityEvicted,
  };
}

interface ArtifactHousekeepingResult {
  projectsScanned: number;
  projectsSkipped: number;
  removed: number;
  bytesReclaimed: number;
  truncated: boolean;
  errors: number;
}

/**
 * Sweep the context-spill artifact stores of every known project. A project
 * whose `cwd` marker is missing or no longer matches its directory hash is
 * skipped whole: without the project identity the reference scan cannot prove
 * any artifact unreferenced, so nothing there is ever deleted.
 */
export async function sweepArtifactStores(opts: {
  config?: CodepilotConfig | undefined;
  now?: number | undefined;
  dryRun?: boolean | undefined;
  maxProjects?: number | undefined;
  maxArtifactsPerProject?: number | undefined;
  timeBudgetMs?: number | undefined;
  rootDir?: string | undefined;
}): Promise<ArtifactHousekeepingResult> {
  const result: ArtifactHousekeepingResult = {
    projectsScanned: 0,
    projectsSkipped: 0,
    removed: 0,
    bytesReclaimed: 0,
    truncated: false,
    errors: 0,
  };
  const now = opts.now ?? Date.now();
  const root = opts.rootDir ?? projectsStateRoot();
  let names: string[];
  try {
    names = (await readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && /^[a-f0-9]{16}$/.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return result;
  }
  const ttlMs = (opts.config?.sessions?.artifactOrphanRetentionMinutes ?? DEFAULT_ARTIFACT_ORPHAN_TTL_MS / 60000) * 60000;
  const deadline = opts.timeBudgetMs !== undefined ? Date.now() + opts.timeBudgetMs : undefined;
  let scannedProjects = 0;
  for (const name of names) {
    if (opts.maxProjects && scannedProjects >= opts.maxProjects) {
      result.truncated = true;
      break;
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      result.truncated = true;
      break;
    }
    let cwd: string;
    try {
      cwd = (await readFile(join(root, name, "cwd"), "utf-8")).trim();
    } catch {
      result.projectsSkipped += 1;
      continue;
    }
    if (!cwd || projectHash(cwd) !== name) {
      result.projectsSkipped += 1;
      continue;
    }
    scannedProjects += 1;
    try {
      const r = await gcProjectArtifacts(cwd, {
        orphanTtlMs: ttlMs,
        now,
        dryRun: opts.dryRun,
        maxArtifacts: opts.maxArtifactsPerProject ?? 500,
        rotationSeed: Math.floor(now / 3600000),
        ...(deadline !== undefined ? { deadlineMs: deadline } : {}),
      });
      result.projectsScanned += 1;
      result.removed += r.removed.length;
      result.bytesReclaimed += r.bytesReclaimed;
      if (r.truncated) result.truncated = true;
    } catch {
      result.errors += 1;
    }
  }
  return result;
}

/** Resolve the artifact housekeeping cadence in milliseconds. */
export function artifactSweepIntervalMs(config?: CodepilotConfig): number {
  const minutes = config?.sessions?.artifactSweepIntervalMinutes;
  return minutes && minutes > 0 ? minutes * 60000 : DEFAULT_ARTIFACT_SWEEP_INTERVAL_MS;
}
