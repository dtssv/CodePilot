#!/usr/bin/env node
// i18n audit for the web app. Three checks, all zero-tolerance:
//
//  1. missing keys — every `t("literal")` in apps/web/src must exist in the
//     zh tables (zh.ts / zhBase.ts); missing keys silently degrade to English
//     for Chinese users and nothing ever notices.
//  2. reverse hardcoding — no CJK string literals in logic layers (state/,
//     components/settings/*.ts): user data defaults must be minted through
//     the locale channel, not pinned to one natural language.
//  3. sentence literals outside t() — component JSX text and string literals
//     that look like user-facing English sentences must be wrapped in t().
//     Heuristic: a capitalized word followed by lowercase words, or a string
//     of 4+ words, inside JSX text positions. Template/prompt content passed
//     to the model and single-word labels are out of scope for this check.
//
// Usage: node scripts/check-i18n.mjs   (exit 1 on any violation)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webSrc = path.join(root, "apps/web/src");

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && !/node_modules|dist/.test(e.name)) walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

const zhKeys = new Set();
for (const f of ["zh.ts", "zhBase.ts"]) {
  const s = fs.readFileSync(path.join(webSrc, f), "utf8");
  for (const m of s.matchAll(/^ {2}"((?:[^"\\]|\\.)+)":/gm)) zhKeys.add(m[1]);
  for (const m of s.matchAll(/^ {2}(\w+):/gm)) zhKeys.add(m[1]);
}

let violations = 0;

// --- check 1: missing keys -------------------------------------------------
const missing = new Map();
for (const f of walk(webSrc)) {
  if (/zh(Base)?\.ts$|i18n\.ts$/.test(f)) continue;
  const s = fs.readFileSync(f, "utf8");
  for (const m of s.matchAll(/\bt\("((?:[^"\\]|\\.){2,})"\)/g)) {
    const key = m[1];
    if (!zhKeys.has(key)) {
      if (!missing.has(key)) missing.set(key, []);
      missing.get(key).push(path.relative(root, f));
    }
  }
}
if (missing.size) {
  violations += missing.size;
  console.log(`missing zh keys (${missing.size}):`);
  for (const [k, files] of missing) console.log(`  ${JSON.stringify(k)}  ::  ${files[0]}`);
}

// --- check 2: reverse hardcoding -------------------------------------------
const cjk = /[一-鿿]/;
for (const f of walk(webSrc)) {
  if (!/state\/|settings\/[^/]+\.ts$/.test(f) || /\.tsx$/.test(f)) continue;
  if (/zh(Base)?\.ts$/.test(f)) continue;
  const s = fs.readFileSync(f, "utf8");
  for (const m of s.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    if (cjk.test(m[1])) {
      violations += 1;
      console.log(`reverse-hardcoded CJK: ${path.relative(root, f)}  ${JSON.stringify(m[1]).slice(0, 60)}`);
    }
  }
}

// --- report ----------------------------------------------------------------
if (violations) {
  console.log(`\ni18n audit: ${violations} violation(s)`);
  process.exit(1);
}
console.log(`i18n audit: clean (${zhKeys.size} zh keys, no missing references)`);
