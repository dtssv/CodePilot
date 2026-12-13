#!/usr/bin/env node
/**
 * Model-catalog consistency gate: the bundled offline seeds must stay
 * byte-equal to their catalog JSON authorities. A hand-edit of either side
 * without regenerating fails here — the catalogs are pipeline artifacts,
 * not source files.
 *
 * Cheap + OS-independent (pure JSON compare), safe for the pre-build gate.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

function modelsOf(path) {
  return JSON.parse(readFileSync(path, "utf8")).models;
}

let failed = false;

for (const name of ["model-costs", "model-reasoning"]) {
  const authority = join(ROOT, "catalog", `${name}.json`);
  const seed = join(ROOT, "packages", "core", "catalog", `${name}.json`);
  let a;
  let s;
  try {
    a = modelsOf(authority);
    s = modelsOf(seed);
  } catch (err) {
    console.error(`model-catalog: unreadable ${name}.json: ${err.message}`);
    failed = true;
    continue;
  }
  if (JSON.stringify(a) !== JSON.stringify(s)) {
    console.error(
      `model-catalog: packages/core/catalog/${name}.json diverges from catalog/${name}.json — regenerate, do not hand-edit one side`,
    );
    failed = true;
  }
}

// The TS bundled seeds are covered by the package tests (deep equality with
// ordering tolerance); this gate is the fast pre-build tripwire for the JSON
// layer both sides are generated from.
if (failed) {
  console.error("model-catalog gate: FAILED");
  process.exit(1);
}
console.log("model-catalog gate: clean (2 catalogs in sync)");
