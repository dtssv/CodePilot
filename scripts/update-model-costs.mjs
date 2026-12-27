#!/usr/bin/env node
/**
 * Regenerate the model cost catalog from OpenRouter's public model list.
 *
 * Source: https://openrouter.ai/api/v1/models (pricing is per token; this
 * script converts to USD per 1M tokens). Models OpenRouter does not list are
 * deliberately not maintained — unknown ids resolve to "unpriced".
 *
 * Writes:
 *   catalog/model-costs.json                              (GitHub catalog source)
 *   packages/core/catalog/model-costs.json                (offline seed)
 *   packages/providers/src/generated/modelCostsTable.ts   (BUNDLED_MODEL_COSTS models block)
 *
 * Usage:
 *   node scripts/update-model-costs.mjs [--input path/to/models.json]
 *   node scripts/update-model-costs.mjs [--input fixture.json] [--root dir] [--updated-at YYYY-MM-DD]
 *   node scripts/update-model-costs.mjs --self-test
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE = process.env.OPENROUTER_MODELS_URL || "https://openrouter.ai/api/v1/models";
const TS_REL = join("packages", "providers", "src", "generated", "modelCostsTable.ts");

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

function pathsFor(root) {
  return {
    catalog: join(root, "catalog", "model-costs.json"),
    seed: join(root, "packages", "core", "catalog", "model-costs.json"),
    table: join(root, TS_REL),
  };
}
const ROOT_ARG = argValue("--root");
const TARGET_ROOT = ROOT_ARG ? ROOT_ARG : ROOT;
const { catalog: CATALOG, seed: SEED, table: TS } = pathsFor(TARGET_ROOT);

const PROVIDER_RANK = new Map(
  [
    "anthropic",
    "openai",
    "google",
    "deepseek",
    "qwen",
    "x-ai",
    "mistralai",
    "meta-llama",
    "meta",
    "moonshotai",
    "z-ai",
    "nvidia",
  ].map((id, i) => [id, i]),
);

const perMillion = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return undefined;
  // 6 decimals is plenty for per-million USD.
  return Math.round(n * 1e6 * 1e6) / 1e6;
};

function readSource() {
  const inputPath = argValue("--input");
  if (inputPath) return JSON.parse(readFileSync(inputPath, "utf8"));
  return fetch(SOURCE, { signal: AbortSignal.timeout(60_000) }).then(async (res) => {
    if (!res.ok) throw new Error(`${SOURCE} returned ${res.status} ${res.statusText}`);
    return res.json();
  });
}

function entryFor(model) {
  const pricing = model.pricing || {};
  const input = perMillion(pricing.prompt);
  const output = perMillion(pricing.completion);
  if (input === undefined || output === undefined) return null;
  const entry = {
    match: "",
    input,
    output,
  };
  const cacheRead = perMillion(pricing.input_cache_read);
  const cacheWrite = perMillion(pricing.input_cache_write);
  if (cacheRead !== undefined) entry.cacheRead = cacheRead;
  if (cacheWrite !== undefined) entry.cacheWrite = cacheWrite;
  const override = Array.isArray(pricing.overrides)
    ? pricing.overrides.find((o) => Number.isFinite(Number(o?.min_prompt_tokens)))
    : undefined;
  if (override) {
    const li = perMillion(override.prompt);
    const lo = perMillion(override.completion);
    if (li !== undefined && lo !== undefined) {
      entry.longContext = { input: li, output: lo };
      const lr = perMillion(override.input_cache_read);
      const lw = perMillion(override.input_cache_write);
      if (lr !== undefined) entry.longContext.cacheRead = lr;
      if (lw !== undefined) entry.longContext.cacheWrite = lw;
      entry.longContextThreshold = Number(override.min_prompt_tokens);
    }
  }
  return entry;
}

export function generateModelCosts(payload, updatedAt) {
  const models = [];
  const seen = new Map();

  for (const model of payload.data ?? []) {
    const id = String(model.id ?? "");
    const slash = id.indexOf("/");
    if (slash <= 0) continue;
    const provider = id.slice(0, slash);
    if (provider === "openrouter") continue;
    // Skip :batch / :free / :online / :thinking and other aliases.
    if (id.includes(":")) continue;
    const entry = entryFor(model);
    if (!entry) continue;
    const basename = id.slice(slash + 1);
    // Dots are version separators (`claude-opus-5.5`, `gpt-6.2-astra`); accept
    // either dots or dashes so Anthropic/OpenAI id styles both match. No trailing
    // `*`: an unknown `-5.1` must not be priced as `-5` (OpenRouter has no 5.1).
    entry.match = `*${basename.replace(/\./g, "[.-]")}`;
    const rank = PROVIDER_RANK.get(provider) ?? 100;
    const prev = seen.get(entry.match);
    if (prev && prev.rank <= rank) continue;
    seen.set(entry.match, { rank, entry });
  }

  for (const { entry } of seen.values()) models.push(entry);
  // More specific basenames first (longer match), so `gpt-5` cannot swallow
  // `gpt-5.4` and `claude-opus-5` cannot swallow `claude-opus-5.5`.
  models.sort((a, b) => b.match.length - a.match.length || a.match.localeCompare(b.match));

  const doc = {
    version: 1,
    updatedAt,
    models,
  };
  const json = JSON.stringify(doc, null, 2) + "\n";

  const tsLines = models.map((m) => {
    const parts = [`match: ${JSON.stringify(m.match)}`, `input: ${m.input}`, `output: ${m.output}`];
    if (m.cacheRead !== undefined) parts.push(`cacheRead: ${m.cacheRead}`);
    if (m.cacheWrite !== undefined) parts.push(`cacheWrite: ${m.cacheWrite}`);
    if (m.longContext) {
      const lc = [
        `input: ${m.longContext.input}`,
        `output: ${m.longContext.output}`,
        ...(m.longContext.cacheRead !== undefined ? [`cacheRead: ${m.longContext.cacheRead}`] : []),
        ...(m.longContext.cacheWrite !== undefined ? [`cacheWrite: ${m.longContext.cacheWrite}`] : []),
      ].join(", ");
      parts.push(`longContext: { ${lc} }`);
    }
    if (m.longContextThreshold !== undefined) {
      parts.push(`longContextThreshold: ${m.longContextThreshold}`);
    }
    return `    { ${parts.join(", ")} },`;
  });
  return { doc, json, tsLines };
}

function readTableTemplate(tablePath) {
  try {
    return readFileSync(tablePath, "utf8");
  } catch {
    return [
      "// Generated model-cost table for the offline seed.",
      "export const BUNDLED_MODEL_COSTS: ModelCostDoc = {",
      "  version: 1,",
      '  updatedAt: "1970-01-01",',
      "  models: [",
      "  ],",
      "};",
      "",
    ].join("\n");
  }
}

async function main() {
  if (process.argv.includes("--self-test")) {
    selfTest();
    return;
  }
  const payload = await readSource();
  const updatedAt = argValue("--updated-at") ?? new Date().toISOString().slice(0, 10);
  const { doc, json, tsLines } = generateModelCosts(payload, updatedAt);
  const ts = readTableTemplate(TS);
  const withDate = ts.replace(/updatedAt: "[^"]*"/, `updatedAt: ${JSON.stringify(doc.updatedAt)}`);
  const modelsRe = /models: \[[\s\S]*?\n  \],\n\};/;
  if (!modelsRe.test(withDate)) {
    throw new Error(`could not find BUNDLED_MODEL_COSTS.models block in ${TS}`);
  }
  const next = withDate.replace(modelsRe, `models: [\n${tsLines.join("\n")}\n  ],\n};`);
  mkdirSync(dirname(CATALOG), { recursive: true });
  mkdirSync(dirname(SEED), { recursive: true });
  mkdirSync(dirname(TS), { recursive: true });
  writeFileSync(CATALOG, json);
  writeFileSync(SEED, json);
  writeFileSync(TS, next);
  console.log(`[model-costs] wrote ${doc.models.length} models from ${payload.data?.length ?? 0} OpenRouter entries`);
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "model-costs-selftest-"));
  try {
    const fixture = {
      data: [
        {
          id: "anthropic/claude-test-1.5",
          pricing: {
            prompt: "0.000002",
            completion: "0.00001",
            input_cache_read: "0.0000002",
            input_cache_write: "0.0000025",
          },
        },
        {
          id: "openai/gpt-test-long",
          pricing: {
            prompt: "0.000001",
            completion: "0.000004",
            overrides: [{ min_prompt_tokens: 200000, prompt: "0.000002", completion: "0.000008" }],
          },
        },
        { id: "openai/gpt-test-long:free", pricing: { prompt: "0", completion: "0" } },
        { id: "badtool/missing-price", pricing: {} },
      ],
    };
    const inputPath = join(dir, "fixture.json");
    writeFileSync(inputPath, JSON.stringify(fixture), "utf8");
    const root = join(dir, "tree");
    const { catalog, seed, table } = pathsFor(root);
    mkdirSync(join(root, "catalog"), { recursive: true });
    mkdirSync(join(root, "packages", "core", "catalog"), { recursive: true });
    mkdirSync(join(root, "packages", "providers", "src", "generated"), { recursive: true });
    writeFileSync(table, readTableTemplate(join(ROOT, TS_REL)), "utf8");
    const script = fileURLToPath(import.meta.url);
    const run = () =>
      spawnSyncChecked(
        process.execPath,
        [script, "--input", inputPath, "--root", root, "--updated-at", "2026-01-02"],
      );
    run();
    const firstCatalog = readFileSync(catalog, "utf8");
    const firstSeed = readFileSync(seed, "utf8");
    const firstTable = readFileSync(table, "utf8");
    run();
    if (
      readFileSync(catalog, "utf8") !== firstCatalog ||
      readFileSync(seed, "utf8") !== firstSeed ||
      readFileSync(table, "utf8") !== firstTable
    ) {
      throw new Error("self-test: repeated --input runs are not deterministic");
    }
    const doc = JSON.parse(firstCatalog);
    if (doc.updatedAt !== "2026-01-02" || doc.models.length !== 2) {
      throw new Error(`self-test: unexpected fixture output ${firstCatalog}`);
    }
    const longModel = doc.models.find((m) => m.match === "*gpt-test-long");
    const claude = doc.models.find((m) => m.match === "*claude-test-1[.-]5");
    if (!longModel || !claude) throw new Error("self-test: expected fixture models missing");
    if (!longModel.longContext || longModel.longContextThreshold !== 200000 || longModel.input !== 1 || longModel.output !== 4) {
      throw new Error("self-test: long-context override pricing lost");
    }
    if (claude.input !== 2 || claude.output !== 10 || claude.cacheRead !== 0.2 || claude.cacheWrite !== 2.5) {
      throw new Error("self-test: dotted-id normalization or cache pricing lost");
    }
    if (doc.models.indexOf(claude) > doc.models.indexOf(longModel)) {
      throw new Error("self-test: longer match must sort before shorter match");
    }
    if (firstSeed !== firstCatalog) throw new Error("self-test: seed diverged from catalog");
    if (!firstTable.includes('match: "*gpt-test-long"') || !firstTable.includes('updatedAt: "2026-01-02"')) {
      throw new Error("self-test: generated TS table was not rewritten");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log("[model-costs] self-test passed");
}

function spawnSyncChecked(command, args) {
  const res = spawnSync(command, args, { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`self-test child failed (${res.status}): ${res.stderr || res.stdout}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
