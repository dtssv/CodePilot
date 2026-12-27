/**
 * Per-model USD price catalog (input / output / cache-read per 1M tokens).
 *
 * Data is authoritative from the GitHub catalog (`catalog/model-costs.json`,
 * refreshed once per calendar day); the {@link BUNDLED_MODEL_COSTS} table in
 * `generated/modelCostsTable.ts` is the offline seed, kept in sync by
 * `packages/core/test/modelCosts.test.ts`.
 *
 * The models block is a pipeline artifact — regenerate with
 * `corepack pnpm catalog:costs`, never hand-edit; the catalog-consistency
 * gate and the seed-sync test both fail on a one-sided edit.
 *
 * Browser-safe: pure data + glob matching, no `node:` imports.
 */

import { BUNDLED_MODEL_COSTS, type ModelCostDoc, type ModelCostEntry } from "./generated/modelCostsTable.js";
import { modelGlobMatch } from "./modelGlob.js";

export { BUNDLED_MODEL_COSTS };

let active: ModelCostDoc = BUNDLED_MODEL_COSTS;

/** Replace the active catalog. Returns false (and keeps the old one) when the
 * document is malformed or has no valid rows. */
export function setModelCostCatalog(doc: unknown): boolean {
  const parsed = parseModelCostDoc(doc);
  if (!parsed) return false;
  active = parsed;
  return true;
}

export function resetModelCostCatalogForTests(): void {
  active = BUNDLED_MODEL_COSTS;
}

/** First catalog row matching this model id. */
export function lookupModelCost(model: string): ModelCostEntry | undefined {
  const m = model.trim();
  if (!m) return undefined;
  return active.models.find((entry) => modelGlobMatch(entry.match, m));
}

function parseModelCostDoc(doc: unknown): ModelCostDoc | null {
  if (!doc || typeof doc !== "object") return null;
  const raw = doc as {
    models?: unknown | undefined;
    version?: unknown | undefined;
    updatedAt?: unknown | undefined;
  };
  if (!Array.isArray(raw.models)) return null;
  const models: ModelCostEntry[] = [];
  for (const item of raw.models) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const match = typeof row.match === "string" ? row.match.trim() : "";
    const input = row.input;
    const output = row.output;
    const cacheRead = row.cacheRead;
    const cacheWrite = row.cacheWrite;
    if (!match) continue;
    if (!isPrice(input) || !isPrice(output)) continue;
    if (cacheRead !== undefined && !isPrice(cacheRead)) continue;
    if (cacheWrite !== undefined && !isPrice(cacheWrite)) continue;
    let longContext: ModelCostEntry["longContext"];
    if (row.longContext !== undefined) {
      if (!row.longContext || typeof row.longContext !== "object") continue;
      const lc = row.longContext as Record<string, unknown>;
      if (!isPrice(lc.input) || !isPrice(lc.output)) continue;
      if (lc.cacheRead !== undefined && !isPrice(lc.cacheRead)) continue;
      if (lc.cacheWrite !== undefined && !isPrice(lc.cacheWrite)) continue;
      longContext = {
        input: lc.input,
        output: lc.output,
        ...(typeof lc.cacheRead === "number" ? { cacheRead: lc.cacheRead } : {}),
        ...(typeof lc.cacheWrite === "number" ? { cacheWrite: lc.cacheWrite } : {}),
      };
    }
    const threshold = row.longContextThreshold;
    if (threshold !== undefined && !isPrice(threshold)) continue;
    models.push({
      match,
      input,
      output,
      ...(typeof cacheRead === "number" ? { cacheRead } : {}),
      ...(typeof cacheWrite === "number" ? { cacheWrite } : {}),
      ...(longContext ? { longContext } : {}),
      ...(typeof threshold === "number" ? { longContextThreshold: threshold } : {}),
    });
  }
  if (models.length === 0) return null;
  return {
    version: typeof raw.version === "number" ? raw.version : 1,
    ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
    models,
  };
}

function isPrice(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}
