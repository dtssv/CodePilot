#!/usr/bin/env node
/**
 * Regenerate the model cost catalog from OpenRouter's public model list.
 *
 * Source: https://openrouter.ai/api/v1/models (pricing is per token; this
 * script converts to USD per 1M tokens). Models OpenRouter does not list are
 * deliberately not maintained — unknown ids resolve to "unpriced".
 *
 * Writes:
 *   catalog/model-costs.json                (GitHub catalog source)
 *   packages/core/catalog/model-costs.json  (offline seed)
 *   packages/core/src/config/modelCosts.ts  (BUNDLED_MODEL_COSTS models block)
 *
 * Usage: node scripts/update-model-costs.mjs [--input path/to/models.json]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const SOURCE = process.env.OPENROUTER_MODELS_URL || "https://openrouter.ai/api/v1/models";
const CATALOG = join(ROOT, "catalog", "model-costs.json");
const SEED = join(ROOT, "packages", "core", "catalog", "model-costs.json");
const TS = join(ROOT, "packages", "core", "src", "config", "modelCosts.ts");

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
  const idx = process.argv.indexOf("--input");
  if (idx !== -1) return JSON.parse(readFileSync(process.argv[idx + 1], "utf8"));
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

const payload = await readSource();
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
  updatedAt: new Date().toISOString().slice(0, 10),
  models,
};
const json = JSON.stringify(doc, null, 2) + "\n";
writeFileSync(CATALOG, json);
writeFileSync(SEED, json);

const tsLines = models.map((m) => {
  const parts = [
    `match: ${JSON.stringify(m.match)}`,
    `input: ${m.input}`,
    `output: ${m.output}`,
  ];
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

const ts = readFileSync(TS, "utf8");
const withDate = ts.replace(
  /updatedAt: "[^"]*"/,
  `updatedAt: ${JSON.stringify(doc.updatedAt)}`,
);
const modelsRe = /models: \[[\s\S]*?\n  \],\n\};/;
if (!modelsRe.test(withDate)) {
  throw new Error(`could not find BUNDLED_MODEL_COSTS.models block in ${TS}`);
}
const next = withDate.replace(
  modelsRe,
  `models: [\n${tsLines.join("\n")}\n  ],\n};`,
);
writeFileSync(TS, next);

console.log(
  `[model-costs] wrote ${models.length} models from ${payload.data?.length ?? 0} OpenRouter entries`,
);
