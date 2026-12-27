// Search-engine catalog: a list of ready-made web_search backends (GitHub JSON
// + daily cache + bundled seed), each a `custom` HTTP template so any JSON
// search API can be configured by picking it from the catalog instead of
// hand-writing the template. Mirrors providerCatalog.ts.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CustomSearchTemplate } from "@codepilot/contracts/config.js";
import { loadCatalogDocument, mergeCatalogById } from "@codepilot/providers/remoteCatalog.js";
import { INLINE_SEARCH_ENGINES_SEED } from "./searchEnginesSeed.js";

/** One catalog entry: a named, ready-to-use custom search backend. */
export interface SearchEngineTemplate {
  /** Stable id, e.g. `brave`, `serper`, `searxng`. */
  id: string;
  displayName: string;
  /** One-line hint shown in the settings / setup UI. */
  description?: string | undefined;
  /** Where to obtain an API key, if any. */
  signupUrl?: string | undefined;
  /** True when the engine needs an API key (surfaced as a key field in UI). */
  needsKey?: boolean | undefined;
  /** Conventional env var holding the key, interpolated into the template. */
  keyEnvVar?: string | undefined;
  /** The HTTP template written to `webSearch.custom` when this engine is chosen. */
  template: CustomSearchTemplate;
}

interface SearchEnginesDoc {
  version?: number | undefined;
  updatedAt?: string | undefined;
  engines?: SearchEngineTemplate[] | undefined;
}

function bundledSearchEngines(): SearchEngineTemplate[] {
  // Prefer the on-disk bundled JSON (dev / npm install), but fall back to the
  // inlined copy below so the seed survives Bun's `--compile` binary, where the
  // relative readFileSync has no backing file in the virtual FS.
  try {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "catalog", "search-engines.json");
    const doc = JSON.parse(readFileSync(path, "utf-8")) as SearchEnginesDoc;
    if (Array.isArray(doc.engines) && doc.engines.length > 0) return doc.engines;
  } catch {
    // fall through to the inlined seed
  }
  return INLINE_SEARCH_ENGINES_SEED;
}

/** Offline / boot fallback (bundled JSON). Prefer {@link listSearchEngines}. */
const SEARCH_ENGINES: readonly SearchEngineTemplate[] = bundledSearchEngines();

/**
 * GitHub catalog (update once per day; keep local forever on failure). Returns
 * the bundled seed merged with the remote list so a picker always has options
 * even offline.
 */
export async function listSearchEngines(opts?: { force?: boolean | undefined }): Promise<SearchEngineTemplate[]> {
  try {
    const { data } = await loadCatalogDocument<SearchEnginesDoc>("search-engines", opts);
    const remote = Array.isArray(data.engines) ? data.engines : [];
    return mergeCatalogById(SEARCH_ENGINES, remote);
  } catch {
    return [...SEARCH_ENGINES];
  }
}
