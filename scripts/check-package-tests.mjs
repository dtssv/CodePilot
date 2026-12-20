#!/usr/bin/env node
// Per-package test-ownership gate. Every package with src/ must prove its own
// behavior in its own test suite:
//   1. a `test` script exists in package.json;
//   2. the script does not hide behind `--passWithNoTests`;
//   3. at least one test file exists under test/;
//   4. at least one test file imports the package's own source (not only
//      sibling packages or node modules);
//   5. core's share of all package test files is a ratchet: it may only go
//      down. Leaf behavior belongs in leaf packages; core tests exist for
//      composition behavior. Long-term target: ≤ 50%.
// Runs inside check-gates.mjs; fails nonzero with actionable output.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const packagesDir = join(root, "packages");
const failures = [];

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (entry.endsWith(".test.ts") || entry.endsWith(".test.tsx")) yield full;
  }
}

const testCounts = new Map();
let totalTests = 0;

for (const entry of readdirSync(packagesDir)) {
  const pkgDir = join(packagesDir, entry);
  if (!statSync(pkgDir).isDirectory()) continue;
  if (!existsSync(join(pkgDir, "src"))) continue;
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) continue;
  const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const label = `packages/${entry}`;

  const testScript = pkg.scripts?.test;
  if (!testScript) {
    failures.push(`${label}: no "test" script in package.json`);
  } else if (testScript.includes("--passWithNoTests")) {
    failures.push(
      `${label}: test script uses --passWithNoTests — the suite must fail when no tests exist`,
    );
  }

  const testDir = join(pkgDir, "test");
  const testFiles = existsSync(testDir) ? [...walk(testDir)] : [];
  testCounts.set(entry, testFiles.length);
  totalTests += testFiles.length;
  if (testFiles.length === 0) {
    failures.push(`${label}: has src/ but no test files under test/`);
    continue;
  }

  const pkgName = pkg.name;
  const importsOwn = testFiles.some((file) => {
    const text = readFileSync(file, "utf8");
    return (
      text.includes(`"${pkgName}/`) ||
      text.includes(`"${pkgName}"`) ||
      text.includes(`'${pkgName}/`) ||
      /from\s+["']\.{1,2}\/.*src\//.test(text) ||
      /from\s+["']\.{1,2}\/src["']/.test(text) ||
      /import\s*\(\s*["']\.{1,2}\/.*src\//.test(text)
    );
  });
  if (!importsOwn) {
    failures.push(
      `${label}: no test file imports the package's own source (${pkgName}/… or ../src/…) — ` +
        `tests must prove behavior in the package that owns it`,
    );
  }
}

// Ratchet: core test-file share may only shrink. The baseline is the measured
// share at introduction; lower the constant as leaf coverage grows. To raise
// it you must edit this file deliberately, which makes the regression visible
// in review.
const CORE_SHARE_BASELINE_NUM = 527;
const CORE_SHARE_BASELINE_DEN = 693;
const coreCount = testCounts.get("core") ?? 0;
if (totalTests > 0 && coreCount / totalTests > CORE_SHARE_BASELINE_NUM / CORE_SHARE_BASELINE_DEN) {
  failures.push(
    `core test-file share regressed: ${coreCount}/${totalTests} ` +
      `(${((coreCount / totalTests) * 100).toFixed(1)}%) exceeds the ratchet baseline ` +
      `${CORE_SHARE_BASELINE_NUM}/${CORE_SHARE_BASELINE_DEN} ` +
      `(${((CORE_SHARE_BASELINE_NUM / CORE_SHARE_BASELINE_DEN) * 100).toFixed(1)}%). ` +
      `New behavior tests belong in the owning leaf package; core covers composition only.`,
  );
}

if (failures.length > 0) {
  console.error(`package test-ownership gate: ${failures.length} violation(s)\n`);
  for (const f of failures) console.error("  - " + f);
  process.exit(1);
}
console.log(
  `package test-ownership gate: clean (${testCounts.size} packages, ${totalTests} test files, ` +
    `core share ${((coreCount / totalTests) * 100).toFixed(1)}%)`,
);
