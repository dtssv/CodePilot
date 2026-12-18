#!/usr/bin/env node
/**
 * Model-catalog consistency gate: the bundled offline seeds must stay
 * byte-equal to their catalog JSON authorities, and the signed manifest must
 * cover exactly the catalog bytes on disk. A hand-edit without regenerating
 * fails here — the catalogs are pipeline artifacts, not source files.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function modelsOf(path) {
  return JSON.parse(readFileSync(path, "utf8")).models;
}

function sha256Hex(text) {
  // Hash the LF-normalized text so a CRLF checkout hashes the same bytes as CI.
  return createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf-8").digest("hex");
}

export function evaluateCatalogTree(treeRoot) {
  const failures = [];
  for (const name of ["model-costs", "model-reasoning"]) {
    const authority = join(treeRoot, "catalog", `${name}.json`);
    const seed = join(treeRoot, "packages", "core", "catalog", `${name}.json`);
    let a;
    let s;
    try {
      a = modelsOf(authority);
      s = modelsOf(seed);
    } catch (err) {
      failures.push(`unreadable ${name}.json: ${err.message}`);
      continue;
    }
    if (JSON.stringify(a) !== JSON.stringify(s)) {
      failures.push(`packages/core/catalog/${name}.json diverges from catalog/${name}.json — regenerate, do not hand-edit one side`);
    }
  }

  try {
    const manifest = JSON.parse(readFileSync(join(treeRoot, "catalog", "manifest.json"), "utf8"));
    if (!manifest.signature?.value) {
      failures.push("catalog/manifest.json carries no signature — run scripts/catalog-sign.mjs");
    } else if (!/^\d{4}-\d{2}-\d{2}/.test(manifest.updatedAt ?? "")) {
      failures.push("manifest updatedAt missing or malformed");
    } else {
      for (const [name, entry] of Object.entries(manifest.catalogs ?? {})) {
        let bytes;
        try {
          bytes = readFileSync(join(treeRoot, "catalog", entry.file), "utf8");
        } catch {
          failures.push(`manifest entry "${name}" points at unreadable ${entry.file}`);
          continue;
        }
        if (sha256Hex(bytes) !== entry.sha256) {
          failures.push(`catalog/${entry.file} changed without re-signing — run scripts/catalog-sign.mjs`);
        }
      }
      const mirror = JSON.parse(readFileSync(join(treeRoot, "packages", "core", "catalog", "manifest.json"), "utf8"));
      if (JSON.stringify(mirror) !== JSON.stringify(manifest)) {
        failures.push("packages/core/catalog/manifest.json diverges from catalog/manifest.json");
      }
    }
  } catch (err) {
    failures.push(`manifest consistency check unreadable: ${err.message}`);
  }
  return failures;
}

function writeJson(path, value) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function writeCatalogFixture(treeRoot) {
  const catalogs = {
    "model-costs.json": { models: [{ id: "m", cost: 1 }] },
    "model-reasoning.json": { models: [{ id: "m", reasoning: true }] },
  };
  const manifest = {
    updatedAt: "2026-01-01T00:00:00.000Z",
    signature: { value: "fixture-signature" },
    catalogs: {},
  };
  for (const [file, value] of Object.entries(catalogs)) {
    const text = JSON.stringify(value, null, 2) + "\n";
    mkdirSync(join(treeRoot, "catalog"), { recursive: true });
    writeFileSync(join(treeRoot, "catalog", file), text);
    writeJson(join(treeRoot, "packages", "core", "catalog", file), value);
    manifest.catalogs[file.replace(/\.json$/, "")] = { file, sha256: sha256Hex(text) };
  }
  writeJson(join(treeRoot, "catalog", "manifest.json"), manifest);
  writeJson(join(treeRoot, "packages", "core", "catalog", "manifest.json"), manifest);
}

function selfTest() {
  const clean = mkdtempSync(join(tmpdir(), "catalog-gate-clean-"));
  const dirty = mkdtempSync(join(tmpdir(), "catalog-gate-dirty-"));
  const unsigned = mkdtempSync(join(tmpdir(), "catalog-gate-unsigned-"));
  try {
    writeCatalogFixture(clean);
    if (evaluateCatalogTree(clean).length !== 0) {
      throw new Error(`clean catalog fixture produced failures: ${evaluateCatalogTree(clean).join("; ")}`);
    }

    writeCatalogFixture(dirty);
    writeJson(join(dirty, "packages", "core", "catalog", "model-costs.json"), { models: [{ id: "m", cost: 2 }] });
    if (!evaluateCatalogTree(dirty).some((failure) => failure.includes("model-costs.json diverges"))) {
      throw new Error("catalog self-test missed authority/seed divergence");
    }

    writeCatalogFixture(unsigned);
    writeFileSync(join(unsigned, "catalog", "model-costs.json"), JSON.stringify({ models: [{ id: "m", cost: 3 }] }) + "\n");
    if (!evaluateCatalogTree(unsigned).some((failure) => failure.includes("changed without re-signing"))) {
      throw new Error("catalog self-test missed an unsigned catalog edit");
    }
  } finally {
    rmSync(clean, { recursive: true, force: true });
    rmSync(dirty, { recursive: true, force: true });
    rmSync(unsigned, { recursive: true, force: true });
  }
}

selfTest();
const failures = evaluateCatalogTree(ROOT);
if (failures.length > 0) {
  for (const failure of failures) console.error(`model-catalog: ${failure}`);
  console.error("model-catalog gate: FAILED");
  process.exit(1);
}
console.log("model-catalog gate: clean (catalogs in sync, signed manifest consistent)");
