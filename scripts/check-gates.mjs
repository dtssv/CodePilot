#!/usr/bin/env node
// Engineering quality gates: dependency/import layering and file-size budgets.
// Runs in CI next to biome; fails nonzero with actionable output.
//
// Gates are declarative, every escape hatch is an explicit budget entry with
// owner + reason, and size budgets ratchet — the ceiling records today's size
// so files can shrink but never grow without a conscious budget edit.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const budgetPath = join(root, "scripts", "engineering-gates.json");
const budget = JSON.parse(readFileSync(budgetPath, "utf8"));

const failures = [];

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) yield full;
  }
}

const coreSrc = join(root, "packages", "core", "src");
const files = [...walk(coreSrc)].filter((f) => !f.includes(`${join(coreSrc, "types")}` + sep() + "turndown"));
function sep() { return process.platform === "win32" ? "\\" : "/"; }

// ---------------------------------------------------------------------------
// Gate 1: import layering. Declarative rules: files under `importer` must not
// import anything matching `forbidden` (path substring of the import target).
// The dependency direction: provider adapters are session-free; config is
// session/agent-free; types stay leafward.
// ---------------------------------------------------------------------------
const IMPORT_RULES = [
  {
    name: "providers are session/agent-free (WS6)",
    importer: /^packages\/core\/src\/providers\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//],
  },
  {
    name: "config is session/agent-free (WS7)",
    importer: /^packages\/core\/src\/config\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//],
  },
  {
    name: "types are leafward (WS7)",
    importer: /^packages\/core\/src\/types\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//, /(["'])\.\.\/tools\//, /(["'])\.\.\/sandbox\//],
  },
  {
    name: "compaction is session-free (WS7 binder direction)",
    importer: /^packages\/core\/src\/compaction\//,
    forbidden: [/(["'])\.\.\/session\/session\.js/, /(["'])\.\.\/agent\/agent-run\//],
  },
];

for (const file of files) {
  const rel = relative(root, file).split(sep()).join("/");
  const src = readFileSync(file, "utf8");
  for (const rule of IMPORT_RULES) {
    if (!rule.importer.test(rel)) continue;
    for (const pat of rule.forbidden) {
      const lines = src.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*import\s/.test(lines[i]) && pat.test(lines[i])) {
          failures.push(
            `[import-gate:${rule.name}] ${rel}:${i + 1}\n  ${lines[i].trim()}`,
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Gate 2: file-size budgets. Any core source file over `defaults.coreMaxLines`
// needs a budget entry { ceiling, owner, reason }; the entry's ceiling is a
// RATCHET — growth past it fails. Entries without justification fail too.
// ---------------------------------------------------------------------------
const maxDefault = budget.defaults.coreMaxLines;
const entries = budget.files;

for (const file of files) {
  const rel = relative(root, file).split(sep()).join("/");
  const lines = readFileSync(file, "utf8").split("\n").length;
  const entry = entries[rel];
  if (!entry) {
    if (lines > maxDefault) {
      failures.push(
        `[size-gate] ${rel}: ${lines} lines exceeds the ${maxDefault}-line default ` +
          `with no budget entry. Split it (preferred — see WS7 decomposition) or add ` +
          `a justified entry to scripts/engineering-gates.json.`,
      );
    }
    continue;
  }
  if (!entry.owner || !entry.reason) {
    failures.push(`[size-gate] ${rel}: budget entry lacks owner/reason`);
    continue;
  }
  if (lines > entry.ceiling) {
    failures.push(
      `[size-gate] ${rel}: ${lines} lines exceeds its ratchet ceiling ${entry.ceiling} ` +
        `(owner: ${entry.owner}). Size budgets only move DOWN — shrink the file or ` +
        `lower the ceiling in the same change.`,
    );
  }
}

if (failures.length > 0) {
  console.error(`engineering gates: ${failures.length} violation(s)\n`);
  for (const f of failures) console.error(f + "\n");
  process.exit(1);
}
console.log(`engineering gates: clean (${files.length} core files checked)`);
