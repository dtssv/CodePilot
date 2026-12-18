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
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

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

// ---------------------------------------------------------------------------
// Signed-manifest consistency: with catalog signing, an edit to any catalog
// file WITHOUT re-running scripts/catalog-sign.mjs leaves a manifest whose
// signed hashes no longer match the bytes — every client would refuse the
// update channel. The crypto verification itself is pinned by the package
// test suite; this gate is the fast pre-build tripwire that the signed hash
// table covers exactly the bytes on disk.
// ---------------------------------------------------------------------------
import { createHash } from "node:crypto";

function sha256Hex(text) {
  // Hash the LF-normalized text so a CRLF checkout hashes the same bytes as CI.
  return createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf-8").digest("hex");
}

try {
  const manifest = JSON.parse(readFileSync(join(ROOT, "catalog", "manifest.json"), "utf8"));
  if (!manifest.signature?.value) {
    console.error("model-catalog: catalog/manifest.json carries no signature — run scripts/catalog-sign.mjs");
    failed = true;
  } else if (!/^\d{4}-\d{2}-\d{2}/.test(manifest.updatedAt ?? "")) {
    console.error("model-catalog: manifest updatedAt missing or malformed");
    failed = true;
  } else {
    for (const [name, entry] of Object.entries(manifest.catalogs ?? {})) {
      let bytes;
      try {
        bytes = readFileSync(join(ROOT, "catalog", entry.file), "utf8");
      } catch {
        console.error(`model-catalog: manifest entry "${name}" points at unreadable ${entry.file}`);
        failed = true;
        continue;
      }
      if (sha256Hex(bytes) !== entry.sha256) {
        console.error(
          `model-catalog: catalog/${entry.file} changed without re-signing — run scripts/catalog-sign.mjs`,
        );
        failed = true;
      }
    }
    // The mirror copy clients actually bundle must be the same signed document.
    const mirror = JSON.parse(readFileSync(join(ROOT, "packages", "core", "catalog", "manifest.json"), "utf8"));
    if (JSON.stringify(mirror) !== JSON.stringify(manifest)) {
      console.error("model-catalog: packages/core/catalog/manifest.json diverges from catalog/manifest.json");
      failed = true;
    }
  }
} catch (err) {
  console.error(`model-catalog: manifest consistency check unreadable: ${err.message}`);
  failed = true;
}

// The TS bundled seeds are covered by the package tests (deep equality with
// ordering tolerance); this gate is the fast pre-build tripwire for the JSON
// layer both sides are generated from.
if (failed) {
  console.error("model-catalog gate: FAILED");
  process.exit(1);
}
console.log("model-catalog gate: clean (catalogs in sync, signed manifest consistent)");
