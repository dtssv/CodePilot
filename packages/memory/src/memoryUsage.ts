// Usage and expiry tracking for progressive memory files. Recall records
// last-used time; unused notes stay on disk so expiry is inspectable, and
// recall skips them once they pass the unused-day budget.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { AutoMemoryConfig } from "./autoMemory.js";

export const USAGE_FILENAME = ".usage.json";
export const EXPIRY_FILENAME = ".expiry.json";
/** Default unused-day budget before a note is treated as expired. 0 disables expiry. */
export const DEFAULT_MAX_UNUSED_DAYS = 30;

export interface MemoryUsageRecord {
  recordedAt: string;
  lastUsed?: string | undefined;
  usageCount: number;
}

export interface MemoryUsageFile {
  notes: Record<string, MemoryUsageRecord>;
}

export interface ExpiredMemoryNote {
  path: string;
  recordedAt: string;
  lastUsed?: string | undefined;
  unusedDays: number;
}

function usagePath(dir: string): string {
  return join(dir, USAGE_FILENAME);
}

function expiryPath(dir: string): string {
  return join(dir, EXPIRY_FILENAME);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.floor((b - a) / 86_400_000));
}

async function readUsage(dir: string): Promise<MemoryUsageFile> {
  try {
    const raw = JSON.parse(await readFile(usagePath(dir), "utf-8")) as MemoryUsageFile;
    if (raw && typeof raw === "object" && raw.notes && typeof raw.notes === "object") {
      return raw;
    }
  } catch {
    /* missing or unreadable — start empty */
  }
  return { notes: {} };
}

async function writeUsage(dir: string, usage: MemoryUsageFile): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(usagePath(dir), `${JSON.stringify(usage, null, 2)}\n`, "utf-8");
}

function relKey(dir: string, absPath: string): string {
  return relative(dir, absPath).split("\\").join("/");
}

export async function recordMemoryWrite(dir: string, absPath: string, recordedAt: string = today()): Promise<void> {
  const usage = await readUsage(dir);
  const key = relKey(dir, absPath);
  const prev = usage.notes[key];
  usage.notes[key] = {
    recordedAt: prev?.recordedAt ?? recordedAt,
    ...(prev?.lastUsed !== undefined ? { lastUsed: prev.lastUsed } : {}),
    usageCount: prev?.usageCount ?? 0,
  };
  await writeUsage(dir, usage);
}

export async function readMemoryUsage(dir: string): Promise<MemoryUsageFile> {
  return readUsage(dir);
}

export async function markMemoryUsedWithUsage(
  dir: string,
  absPaths: readonly string[],
  usage: MemoryUsageFile,
  now: string = today(),
): Promise<void> {
  if (absPaths.length === 0) return;
  for (const abs of absPaths) {
    const key = relKey(dir, abs);
    const prev = usage.notes[key];
    usage.notes[key] = {
      recordedAt: prev?.recordedAt ?? now,
      lastUsed: now,
      usageCount: (prev?.usageCount ?? 0) + 1,
    };
  }
  await writeUsage(dir, usage);
}

export async function markMemoryUsed(dir: string, absPaths: readonly string[]): Promise<void> {
  if (absPaths.length === 0) return;
  const usage = await readUsage(dir);
  await markMemoryUsedWithUsage(dir, absPaths, usage);
}

export async function unusedDaysFor(dir: string, absPath: string, now: string = today()): Promise<number> {
  const usage = await readUsage(dir);
  const rec = usage.notes[relKey(dir, absPath)];
  const anchor = rec?.lastUsed ?? rec?.recordedAt;
  if (!anchor) return 0;
  return daysBetween(anchor, now);
}

export async function isMemoryExpired(dir: string, absPath: string, maxUnusedDays: number, now: string = today()): Promise<boolean> {
  if (maxUnusedDays <= 0) return false;
  const usage = await readUsage(dir);
  const rec = usage.notes[relKey(dir, absPath)];
  // Untracked files stay eligible: they predate usage recording.
  if (!rec) return false;
  return daysBetween(rec.lastUsed ?? rec.recordedAt, now) > maxUnusedDays;
}

/** Expired notes for an already-list and already-read usage snapshot. */
export function expiredMemoryNotesForFiles(
  dir: string,
  files: readonly string[],
  usage: MemoryUsageFile,
  maxUnusedDays: number,
  now: string = today(),
): ExpiredMemoryNote[] {
  if (maxUnusedDays <= 0) return [];
  const expired: ExpiredMemoryNote[] = [];
  for (const abs of files) {
    const rec = usage.notes[relKey(dir, abs)];
    if (!rec) continue;
    const unusedDays = daysBetween(rec.lastUsed ?? rec.recordedAt, now);
    if (unusedDays > maxUnusedDays) {
      expired.push({
        path: abs,
        recordedAt: rec.recordedAt,
        ...(rec.lastUsed ? { lastUsed: rec.lastUsed } : {}),
        unusedDays,
      });
    }
  }
  return expired;
}

/** Persist the operator-facing expiry snapshot only when its content changed. */
export async function writeExpirySnapshotIfChanged(
  dir: string,
  expired: readonly ExpiredMemoryNote[],
  maxUnusedDays: number,
  now: string = today(),
): Promise<void> {
  const body = `${JSON.stringify({ updatedAt: now, maxUnusedDays, expired }, null, 2)}\n`;
  try {
    if ((await readFile(expiryPath(dir), "utf-8")) === body) return;
  } catch {
    /* absent or unreadable: write below */
  }
  await mkdir(dir, { recursive: true }).catch(() => undefined);
  await writeFile(expiryPath(dir), body, "utf-8").catch(() => undefined);
}

/** Snapshot currently expired notes so operators can inspect them without
 * deleting the bodies. Recall reads this list only as a skip set. */
export async function refreshExpirySnapshot(
  cwd: string,
  cfg: AutoMemoryConfig & { maxUnusedDays?: number | undefined } = {
    enabled: true,
  },
  now: string = today(),
): Promise<ExpiredMemoryNote[]> {
  const { autoMemoryDir, listRecallFiles } = await import("./autoMemory.js");
  const dir = autoMemoryDir(cwd, cfg.rootDir);
  const maxUnusedDays = cfg.maxUnusedDays ?? DEFAULT_MAX_UNUSED_DAYS;
  const files = await listRecallFiles(dir).catch(() => [] as string[]);
  if (files.length === 0) return [];
  const usage = maxUnusedDays > 0 ? await readUsage(dir) : { notes: {} };
  const expired = expiredMemoryNotesForFiles(dir, files, usage, maxUnusedDays, now);
  await writeExpirySnapshotIfChanged(dir, expired, maxUnusedDays, now);
  return expired;
}

export async function listExpiredMemoryNotes(
  cwd: string,
  cfg: AutoMemoryConfig & { maxUnusedDays?: number | undefined } = {
    enabled: true,
  },
): Promise<ExpiredMemoryNote[]> {
  return refreshExpirySnapshot(cwd, cfg);
}
