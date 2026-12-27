#!/usr/bin/env node
/**
 * Propagate the reasoning catalog authority to its bundled copies.
 *
 * `catalog/model-reasoning.json` is the single edit point (hand-curated:
 * reasoning tiers are vendor facts no public API publishes). This script
 * propagates it mechanically so the three copies cannot drift:
 *
 *   catalog/model-reasoning.json                (authority, edit this)
 *   packages/core/catalog/model-reasoning.json  (offline seed copy)
 *   packages/providers/src/modelReasoning.ts  (BUNDLED_MODEL_REASONING)
 *
 * Scope: the `models` array and `updatedAt` propagate verbatim. The `wires`
 * block is near-static infrastructure (changes only when a provider invents
 * a new wire format) and carries explanatory comments in the TS seed — edit
 * it in both places; the seed-sync test fails if they diverge.
 *
 * Usage: node scripts/update-model-reasoning.mjs [--date YYYY-MM-DD]
 */
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const AUTHORITY = join(ROOT, "catalog", "model-reasoning.json");
const SEED = join(ROOT, "packages", "core", "catalog", "model-reasoning.json");
const TS = join(ROOT, "packages", "providers", "src", "modelReasoning.ts");

const dateIdx = process.argv.indexOf("--date");
// The authority JSON is the human edit point: never reserialize it (the
// editor owns its formatting). The seed is a byte copy; only the TS seed is
// machine-formatted. --date bumps updatedAt by targeted line replacement so
// even then the rest of the file stays byte-identical.
const authorityText = readFileSync(AUTHORITY, "utf8");
const authority = JSON.parse(authorityText);
const updatedAt = dateIdx !== -1 ? process.argv[dateIdx + 1] : authority.updatedAt;

function tsLiteral(value, indent) {
  const pad = " ".repeat(indent);
  const inner = " ".repeat(indent + 2);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[${value.map((v) => tsLiteral(v, 0)).join(", ")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    const inline = entries.map(([k, v]) => `${/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(k) ? k : JSON.stringify(k)}: ${tsLiteral(v, 0)}`);
    if (inline.join(", ").length <= 88) return `{ ${inline.join(", ")} }`;
    return `{\n${entries.map(([k, v]) => `${inner}${/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(k) ? k : JSON.stringify(k)}: ${tsLiteral(v, indent + 2)},`).join("\n")}\n${pad}}`;
  }
  return JSON.stringify(value);
}

// Compose the models array in the TS seed's layout: single-line entries when
// they fit, multi-line otherwise — matching the file's existing style.
const tsLines = authority.models.map((m) => {
  const parts = [`match: ${JSON.stringify(m.match)}`, `wire: ${JSON.stringify(m.wire)}`];
  parts.push(`levels: [${m.levels.map((l) => JSON.stringify(l)).join(", ")}]`);
  if (m.default !== undefined) parts.push(`default: ${JSON.stringify(m.default)}`);
  if (m.budgets !== undefined) {
    const budgetParts = Object.entries(m.budgets).map(([k, v]) => `${k}: ${v}`);
    parts.push(`budgets: { ${budgetParts.join(", ")} }`);
  }
  if (m.description !== undefined) parts.push(`description: ${JSON.stringify(m.description)}`);
  const inline = `{ ${parts.join(", ")} }`;
  // The seed file's own style inlines entries up to ~150 chars; entries with
  // a budgets table always expand multi-line (they are inherently wide).
  if (m.budgets === undefined && inline.length <= 150) return `    ${inline},`;
  // Multi-line entries in the seed trail a comma on every property line.
  const head = `    {\n${parts.map((part) => `      ${part},`).join("\n")}\n    },`;
  return head;
});

// Compute all outputs before writing anything — a malformed TS target aborts
// the run with zero files written rather than half-propagating.
const ts = readFileSync(TS, "utf8");
const withDate = ts.replace(/updatedAt: "[^"]*"/, `updatedAt: ${JSON.stringify(updatedAt)}`);
const modelsRe = /models: \[[\s\S]*?\n  \],\n\};/;
if (!modelsRe.test(withDate)) {
  throw new Error(`could not find BUNDLED_MODEL_REASONING.models block in ${TS}`);
}
const next = withDate.replace(modelsRe, `models: [\n${tsLines.join("\n")}\n  ],\n};`);

// Wires must already agree — this script does not propagate them, so a wires
// edit in the authority without the TS mirror is an error, not a silent pass.
function wireKeysOf(doc) {
  return JSON.stringify(Object.keys(doc.wires ?? {}).sort());
}
const tsWiresMatch = ts.match(/wires: \{[\s\S]*?\n  \},\n  models:/);
if (!tsWiresMatch) throw new Error(`could not find wires block in ${TS}`);
for (const key of Object.keys(authority.wires ?? {})) {
  if (!tsWiresMatch[0].includes(`${JSON.stringify(key)}:`) && !new RegExp(`\\b${key}\\s*:`).test(tsWiresMatch[0])) {
    throw new Error(`authority wires key ${key} missing from TS seed — wires are hand-mirrored; edit both, then rerun`);
  }
}
void wireKeysOf;

if (dateIdx !== -1 && updatedAt !== authority.updatedAt) {
  const dateLine = new RegExp('"updatedAt": "' + authority.updatedAt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '"');
  if (!dateLine.test(authorityText)) throw new Error(`updatedAt line not found verbatim in ${AUTHORITY}`);
  writeFileSync(AUTHORITY, authorityText.replace(dateLine, `"updatedAt": "${updatedAt}"`));
}
copyFileSync(AUTHORITY, SEED);
writeFileSync(TS, next);

console.log(`[model-reasoning] propagated ${authority.models.length} models (updatedAt ${updatedAt})`);
