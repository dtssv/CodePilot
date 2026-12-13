// File-state snapshots for checkpoint rewind (per-file fallback).
//
// `createSnapshot` stores on-disk content of every touched file (at a checkpoint
 // boundary, pre-edit). `rewindToSnapshot` restores them; files created after are
 // deleted, deleted ones restored. Under `~/.codepilot/projects/<hash>/snapshots/`.
 //
 // Quota is per sessionId so one busy session cannot silently evict another
 // session's undo points. Shadow-git WorkspaceTracker remains the primary
 // bash/MCP undo path; these blobs are the fail-soft fallback.

import { mkdir, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { projectStatePath } from "@codepilot/paths/projectState.js";

const MANIFEST_NAME = "manifest.json";
/** Max retained per-file snapshots for a single session (oldest pruned first). */
const DEFAULT_MAX_SNAPSHOTS_PER_SESSION = 100;
/** Cap for manifests written before session scoping existed. */
const DEFAULT_MAX_LEGACY_SNAPSHOTS = 50;
const TOMBSTONE = "__TOMBSTONE__";

interface SnapshotManifest {
  id: string;
  label: string;
  createdAt: string;
  /** Owning session; absent on pre-scoping manifests (legacy pool). */
  sessionId?: string;
  /** Map of repo-relative path → blob filename within the snapshot dir. */
  files: Record<string, string>;
}

interface SnapshotEntry {
  id: string;
  label: string;
  createdAt: string;
  fileCount: number;
  sessionId?: string;
}

type SnapshotCreateOpts = {
  maxSnapshots?: number;
  /** When set, prune only this session's pool. */
  sessionId?: string;
};

function snapshotsRoot(cwd: string): string {
  return projectStatePath(cwd, "snapshots");
}

function snapshotDir(cwd: string, id: string): string {
  return join(snapshotsRoot(cwd), id);
}

function manifestPath(cwd: string, id: string): string {
  return join(snapshotDir(cwd, id), MANIFEST_NAME);
}

/** List all snapshots (oldest first), with summary metadata. */
export async function listSnapshots(
  cwd: string,
  opts: { sessionId?: string } = {},
): Promise<SnapshotEntry[]> {
  const root = snapshotsRoot(cwd);
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const out: SnapshotEntry[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      const m = JSON.parse(
        await readFile(join(root, e.name, MANIFEST_NAME), "utf-8"),
      ) as SnapshotManifest;
      if (opts.sessionId !== undefined) {
        if ((m.sessionId ?? undefined) !== opts.sessionId) continue;
      }
      out.push({
        id: m.id,
        label: m.label,
        createdAt: m.createdAt,
        fileCount: Object.keys(m.files).length,
        ...(m.sessionId ? { sessionId: m.sessionId } : {}),
      });
    } catch {
      /* skip malformed */
    }
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * Create a snapshot of the given files' current on-disk content (typically
 * every file the agent has touched this session) and return the snapshot id.
 */
export async function createSnapshot(
  cwd: string,
  paths: string[],
  label: string,
  opts: SnapshotCreateOpts = {},
): Promise<string> {
  const contents = new Map<string, Buffer | null>();
  for (const p of paths) {
    const abs = resolve(cwd, p);
    contents.set(abs, await readFileOrNull(abs));
  }
  return createSnapshotFromContents(cwd, contents, label, opts);
}

/** Current bytes of `abs`, or null when it does not exist. */
export async function readFileOrNull(abs: string): Promise<Buffer | null> {
  try {
    return await readFile(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Create a snapshot from already-captured contents (path → bytes, or null for
 * "did not exist", which rewind turns into a delete). Used for pre-images taken
 * just before a tool overwrote the file.
 */
export async function createSnapshotFromContents(
  cwd: string,
  contents: Map<string, Buffer | null>,
  label: string,
  opts: SnapshotCreateOpts = {},
): Promise<string> {
  const id = randomUUID().slice(0, 8);
  const dir = snapshotDir(cwd, id);
  await mkdir(dir, { recursive: true });
  const files: Record<string, string> = {};
  let blobIdx = 0;
  for (const [p, content] of contents) {
    const rel = relative(cwd, resolve(cwd, p));
    if (content === null) {
      files[rel] = TOMBSTONE;
      continue;
    }
    const blobName = `${String(blobIdx++).padStart(4, "0")}.blob`;
    await writeFile(join(dir, blobName), content);
    files[rel] = blobName;
  }
  const manifest: SnapshotManifest = {
    id,
    label,
    createdAt: new Date().toISOString(),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    files,
  };
  await writeFile(manifestPath(cwd, id), JSON.stringify(manifest, null, 2), "utf-8");
  const max =
    opts.maxSnapshots ??
    (opts.sessionId
      ? DEFAULT_MAX_SNAPSHOTS_PER_SESSION
      : DEFAULT_MAX_LEGACY_SNAPSHOTS);
  await pruneSnapshots(cwd, max, opts.sessionId);
  return id;
}

/** Restore every tracked file to its snapshot-time state.
 *
 * `guardSnapshotId` turns on the divergence guard for undo semantics: the
 * guard snapshot captures the state the user last saw (the post-turn "after"
 * image). A file whose current bytes differ from its guard blob — modified,
 * or deleted outright — carries work the user did AFTER that point, and
 * reverting it would silently clobber their independent edits. Diverged
 * files are skipped and reported in `diverged`, never written. Rewind proper
 * passes no guard: it is an explicit total-revert instruction. */
export async function rewindToSnapshot(
  cwd: string,
  id: string,
  opts: { guardSnapshotId?: string } = {},
): Promise<{
  restored: string[];
  deleted: string[];
  diverged: string[];
}> {
  const dir = snapshotDir(cwd, id);
  if (!existsSync(dir)) {
    throw new Error(`snapshot ${id} not found`);
  }
  const manifest = JSON.parse(
    await readFile(manifestPath(cwd, id), "utf-8"),
  ) as SnapshotManifest;
  let guard: SnapshotManifest | null = null;
  let guardDir = "";
  if (opts.guardSnapshotId) {
    try {
      guard = JSON.parse(
        await readFile(manifestPath(cwd, opts.guardSnapshotId), "utf-8"),
      ) as SnapshotManifest;
      guardDir = snapshotDir(cwd, opts.guardSnapshotId);
    } catch {
      guard = null; // no reference point — proceed unguarded
    }
  }
  const divergedSet = new Set<string>();
  // Returns true when the file at `abs` is byte-identical to its guard blob
  // (or no guard verdict is possible). Missing-on-disk with a non-tombstone
  // guard entry is divergence too — deleting the file IS a post-turn edit.
  const unchangedSinceGuard = async (rel: string, abs: string): Promise<boolean> => {
    if (!guard) return true;
    const gb = guard.files[rel];
    if (gb === undefined || gb === TOMBSTONE) return true; // no reference point
    try {
      const guardBytes = await readFile(join(guardDir, gb));
      if (!existsSync(abs)) return false; // user deleted it post-turn
      const current = await readFile(abs);
      return current.equals(guardBytes);
    } catch {
      return true; // unreadable reference — proceed rather than block the undo
    }
  };
  const restored: string[] = [];
  const deleted: string[] = [];
  const diverged: string[] = [];
  for (const [rel, blobName] of Object.entries(manifest.files)) {
    const abs = resolve(cwd, rel);
    if (blobName === TOMBSTONE) {
      // File did not exist at snapshot time — delete it if present now.
      if (existsSync(abs)) {
        if (!(await unchangedSinceGuard(rel, abs))) {
          diverged.push(rel);
          divergedSet.add(rel);
          continue;
        }
        await rm(abs);
        deleted.push(rel);
      }
      continue;
    }
    if (existsSync(abs) && !(await unchangedSinceGuard(rel, abs))) {
      diverged.push(rel);
      divergedSet.add(rel);
      continue;
    }
    if (!existsSync(abs) && guard?.files[rel] && guard.files[rel] !== TOMBSTONE) {
      // Present post-turn, gone now: the user deleted it after the turn.
      diverged.push(rel);
      divergedSet.add(rel);
      continue;
    }
    const content = await readFile(join(dir, blobName));
    const parent = resolve(abs, "..");
    if (!existsSync(parent)) await mkdir(parent, { recursive: true });
    await writeFile(abs, content);
    restored.push(rel);
  }
  return { restored, deleted, diverged };
}

/** Delete a snapshot by id. */
async function deleteSnapshot(cwd: string, id: string): Promise<void> {
  const dir = snapshotDir(cwd, id);
  if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
}

/**
 * Keep only the most recent `max` snapshots in one pool.
 * When `sessionId` is set, only that session's manifests are considered.
 * When omitted, only legacy (no sessionId) manifests are pruned.
 */
async function pruneSnapshots(
  cwd: string,
  max: number,
  sessionId?: string,
): Promise<void> {
  const all = await listSnapshots(cwd);
  const pool =
    sessionId !== undefined
      ? all.filter((s) => s.sessionId === sessionId)
      : all.filter((s) => !s.sessionId);
  if (pool.length <= max) return;
  const toRemove = pool.slice(0, pool.length - max);
  for (const s of toRemove) {
    await deleteSnapshot(cwd, s.id);
  }
}
