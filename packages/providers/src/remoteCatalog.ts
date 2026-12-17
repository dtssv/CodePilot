/**
 * Remote catalogs (connectors, provider templates, …).
 *
 * - Serve from local cache forever when present (weak/offline safe).
 * - At most one update attempt per local calendar day.
 * - Failed update → keep previous cache (or bundled seed); do not clear it.
 *
 * Source: GitHub `catalog/*.json` (override with CODEPILOT_CATALOG_BASE_URL).
 * Disk: `~/.codepilot/catalog/`. Bundled offline copy: `packages/core/catalog/`.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyCatalogBytes, verifyManifest } from "./catalogSign.js";
import { setModelReasoningCatalog } from "./modelReasoning.js";
import { setModelCostCatalog } from "./modelCosts.js";

const DEFAULT_BASE =
  "https://raw.githubusercontent.com/dtssv/CodePilot/main/catalog";

type CatalogName =
  | "connectors"
  | "provider-templates"
  | "search-engines"
  | "mcp-markets"
  | "plugins"
  | "model-reasoning"
  | "model-costs"
  | "manifest";

interface CacheFile<T> {
  /** Last time content was successfully replaced. */
  fetchedAt: number;
  /** Last network attempt (success or fail) — drives once-per-day retry. */
  lastAttemptAt: number;
  source: string;
  /** The signed manifest's updatedAt this content was verified against.
   * Missing on envelopes written before catalog signing existed — treated
   * as epoch, so the first signed update always clears freshness. */
  manifestUpdatedAt?: string;
  data: T;
}

const memory = new Map<string, CacheFile<unknown>>();

function catalogBaseUrl(): string {
  const env = process.env.CODEPILOT_CATALOG_BASE_URL?.trim();
  return (env && env.replace(/\/+$/, "")) || DEFAULT_BASE;
}

function cacheDir(): string {
  const env = process.env.CODEPILOT_CATALOG_CACHE_DIR?.trim();
  return env || join(homedir(), ".codepilot", "catalog");
}

function cachePath(name: CatalogName): string {
  return join(cacheDir(), `${name}.json`);
}

function bundledCandidates(name: CatalogName): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  // The catalog JSONs are dev-time data shared by several core subsystems and
  // live in the composition root's `core/catalog`; this module's package-local
  // candidate covers any future package-bundled copy. In a compiled binary no
  // backing file exists and every read fails — callers fall back to inlined
  // seed literals instead.
  return [
    join(here, "..", "catalog", `${name}.json`),
    join(here, "..", "..", "core", "catalog", `${name}.json`),
  ];
}

function fileName(name: CatalogName): string {
  return `${name}.json`;
}

function sameLocalDay(a: number, b = Date.now()): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

/** True when we should hit the network (no cache, or last attempt not today). */
export function shouldAttemptDailyUpdate(cache: { lastAttemptAt?: number; fetchedAt: number } | null): boolean {
  if (!cache) return true;
  const anchor = cache.lastAttemptAt ?? cache.fetchedAt;
  return !sameLocalDay(anchor);
}

async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as T;
  } catch {
    return null;
  }
}

async function writeCacheEnvelope<T>(name: CatalogName, envelope: CacheFile<T>): Promise<void> {
  memory.set(name, envelope as CacheFile<unknown>);
  await mkdir(cacheDir(), { recursive: true });
  await writeFile(cachePath(name), JSON.stringify(envelope, null, 2) + "\n", "utf-8");
}

async function writeCache<T>(
  name: CatalogName,
  source: string,
  data: T,
  times: { fetchedAt: number; lastAttemptAt: number },
): Promise<CacheFile<T>> {
  const envelope: CacheFile<T> = {
    fetchedAt: times.fetchedAt,
    lastAttemptAt: times.lastAttemptAt,
    source,
    data,
  };
  await writeCacheEnvelope(name, envelope);
  return envelope;
}

async function markAttemptOnly<T>(name: CatalogName, existing: CacheFile<T>): Promise<void> {
  const now = Date.now();
  await writeCache(name, existing.source, existing.data, {
    fetchedAt: existing.fetchedAt,
    lastAttemptAt: now,
  });
}

async function fetchRemoteText(name: string): Promise<string | null> {
  const url = `${catalogBaseUrl()}/${fileName(name as CatalogName)}`;
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "CodePilot-catalog/1" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

/** Fetch one catalog through the signed-manifest trust root: verify the
 * manifest signature, refuse rollback (signed updatedAt older than what the
 * cache already verified), then accept the catalog bytes only when their
 * sha256 matches the signed entry. Every failure mode returns null — the
 * caller's fallback chain (previous cache → bundled seed) is the fail-closed
 * half of the design. */
async function fetchVerifiedCatalog(
  name: CatalogName,
  cachedManifestUpdatedAt: string | undefined,
): Promise<{ data: unknown; manifestUpdatedAt: string } | null> {
  const manifestText = await fetchRemoteText("manifest");
  if (manifestText == null) return null;
  const verification = verifyManifest(manifestText);
  if (!verification.ok) return null;
  const incoming = verification.manifest.updatedAt;
  if (cachedManifestUpdatedAt && incoming < cachedManifestUpdatedAt) {
    // A validly-signed but older manifest is a rollback replay, not an update.
    return null;
  }
  const bytes = await fetchRemoteText(name);
  if (bytes == null) return null;
  const hashCheck = verifyCatalogBytes(name, bytes, verification.manifest);
  if (!hashCheck.ok) return null;
  try {
    return { data: JSON.parse(bytes), manifestUpdatedAt: incoming };
  } catch {
    return null;
  }
}

async function readLocalCache<T>(name: CatalogName): Promise<CacheFile<T> | null> {
  const mem = memory.get(name) as CacheFile<T> | undefined;
  if (mem?.data != null) return mem;
  const disk = await readJsonFile<CacheFile<T>>(cachePath(name));
  if (disk?.data != null) {
    // Back-compat: older caches without lastAttemptAt
    if (typeof disk.lastAttemptAt !== "number") disk.lastAttemptAt = disk.fetchedAt;
    memory.set(name, disk as CacheFile<unknown>);
    return disk;
  }
  return null;
}

/** Overlay merge by id: remote entries replace same-id seed entries, unknown
 * ids append in overlay order. Every catalog consumer merges the same way —
 * the rule lives here so dedup/ordering semantics cannot drift per catalog. */
export function mergeCatalogById<T extends { id: string }>(base: readonly T[], overlay: readonly T[]): T[] {
  const map = new Map<string, T>();
  for (const item of base) map.set(item.id, item);
  for (const item of overlay) {
    if (item?.id) map.set(item.id, item);
  }
  return [...map.values()];
}

async function seedFromBundled<T>(name: CatalogName): Promise<CacheFile<T> | null> {
  let bundled: T | null = null;
  for (const path of bundledCandidates(name)) {
    bundled = await readJsonFile<T>(path);
    if (bundled != null) break;
  }
  if (bundled == null) return null;
  // fetchedAt=0 so the next load (or same load path) still attempts a remote update today.
  return writeCache(name, `bundled:${fileName(name)}`, bundled, {
    fetchedAt: 0,
    lastAttemptAt: 0,
  });
}

/**
 * Load catalog: always return local data when available.
 * Once per calendar day, try GitHub; on failure keep serving the old file.
 */
export async function loadCatalogDocument<T>(
  name: CatalogName,
  opts?: { force?: boolean },
): Promise<{ data: T; source: "memory" | "cache" | "remote" | "bundled" }> {
  const force = opts?.force === true;
  let local = await readLocalCache<T>(name);
  if (!local) {
    local = await seedFromBundled<T>(name);
  }

  const attempt = force || shouldAttemptDailyUpdate(local);
  if (attempt) {
    const remote = await fetchVerifiedCatalog(name, local?.manifestUpdatedAt);
    if (remote != null) {
      const now = Date.now();
      await writeCacheEnvelope(name, {
        fetchedAt: now,
        lastAttemptAt: now,
        source: `${catalogBaseUrl()}/${fileName(name)}`,
        manifestUpdatedAt: remote.manifestUpdatedAt,
        data: remote.data as T,
      });
      return { data: remote.data as T, source: "remote" };
    }
    if (local) {
      await markAttemptOnly(name, local);
    }
  }

  if (local?.data != null) {
    const src = local.source.startsWith("bundled:") ? "bundled" : "cache";
    return { data: local.data, source: memory.has(name) && src === "cache" ? "memory" : src };
  }

  throw new Error(`Catalog unavailable: ${name}`);
}

export async function syncModelCostCatalog(opts?: { force?: boolean }): Promise<{
  source: "memory" | "cache" | "remote" | "bundled" | "unavailable";
  applied: boolean;
}> {
  try {
    const { data, source } = await loadCatalogDocument<unknown>("model-costs", opts);
    return { source, applied: setModelCostCatalog(data) };
  } catch {
    return { source: "unavailable", applied: false };
  }
}

/** Force a network refresh today (still keeps old data if fetch fails). */
async function refreshAllCatalogs(): Promise<{
  connectors: string;
  providers: string;
  searchEngines: string;
  markets: string;
  plugins: string;
  modelReasoning: string;
  modelCosts: string;
}> {
  const c = await loadCatalogDocument("connectors", { force: true });
  const p = await loadCatalogDocument("provider-templates", { force: true });
  const s = await loadCatalogDocument("search-engines", { force: true });
  const m = await loadCatalogDocument("mcp-markets", { force: true });
  const pl = await loadCatalogDocument("plugins", { force: true });
  const mr = await loadCatalogDocument("model-reasoning", { force: true });
  const mc = await loadCatalogDocument("model-costs", { force: true });
  return {
    connectors: c.source,
    providers: p.source,
    searchEngines: s.source,
    markets: m.source,
    plugins: pl.source,
    modelReasoning: mr.source,
    modelCosts: mc.source,
  };
}

/**
 * Apply the GitHub `model-reasoning` catalog to the in-memory tier resolver.
 * Same once-per-calendar-day policy as every other catalog; a malformed or
 * unreachable document keeps the previously applied (or bundled) tiers.
 * Never throws — callers may fire-and-forget it at process boot.
 */
export async function syncModelReasoningCatalog(opts?: { force?: boolean }): Promise<{
  source: "memory" | "cache" | "remote" | "bundled" | "unavailable";
  applied: boolean;
}> {
  try {
    const { data, source } = await loadCatalogDocument<unknown>("model-reasoning", opts);
    return { source, applied: setModelReasoningCatalog(data) };
  } catch {
    return { source: "unavailable", applied: false };
  }
}

export function resetCatalogMemoryForTests(): void {
  memory.clear();
}

function catalogCacheExists(name: CatalogName): boolean {
  return existsSync(cachePath(name));
}
