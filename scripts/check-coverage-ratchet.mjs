#!/usr/bin/env node
// Per-file coverage ratchet: the global 60% threshold stops the average from
// slipping but lets any single file rot to zero. This gate records a per-file
// line-coverage floor and fails when a file drops below its floor — coverage
// only moves up.
//
// Input: packages/core/coverage/coverage-summary.json (json-summary reporter).
// Floors: scripts/coverage-floors.json —
//   defaults.newFileMin   floor for files with no entry yet
//   floors[file]          ratcheted floor, regenerate upward as coverage grows
//   exempt[file]          { owner, reason } — escape hatch, same discipline as
//                         the size budgets in engineering-gates.json
//
// Regenerate floors after improving coverage:
//   node scripts/check-coverage-ratchet.mjs --write-floors

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const summaryPath = join(root, "packages", "core", "coverage", "coverage-summary.json");
const floorsPath = join(root, "scripts", "coverage-floors.json");

if (!existsSync(summaryPath)) {
  console.error(
    "coverage-summary.json not found — run `corepack pnpm --filter @codepilot/core test:coverage` first.",
  );
  process.exit(2);
}

const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
const floorsDoc = existsSync(floorsPath)
  ? JSON.parse(readFileSync(floorsPath, "utf8"))
  : { defaults: { newFileMin: 60 }, floors: {}, exempt: {} };

const PREFIX = "packages/core/";
const perFile = {};
for (const [path, entry] of Object.entries(summary)) {
  if (path === "total") continue;
  // v8 reports absolute paths; normalize to repo-relative.
  const rel = path.includes(PREFIX) ? path.slice(path.indexOf(PREFIX)) : path;
  perFile[rel] = entry.lines.pct;
}

if (process.argv.includes("--write-floors")) {
  const floors = {};
  for (const [file, pct] of Object.entries(perFile).sort()) {
    // Floor carries a 1-point noise buffer: integration-heavy suites vary
    // run-to-run by fractions of a percent (timing-dependent branch reach),
    // and a gate that fires on measurement jitter trains people to ignore it.
    // Real regressions — deleted tests, new untested logic — move coverage by
    // far more than this. Upward drift is locked in on deliberate regeneration.
    floors[file] = Math.max(0, Math.floor(pct) - 1);
  }
  const out = { ...floorsDoc, floors };
  writeFileSync(floorsPath, JSON.stringify(out, null, 2) + "\n");
  console.log(`floors written for ${Object.keys(floors).length} files`);
  process.exit(0);
}

const failures = [];
for (const [file, pct] of Object.entries(perFile)) {
  const exempt = floorsDoc.exempt[file];
  if (exempt) {
    if (!exempt.owner || !exempt.reason) {
      failures.push(`${file}: exemption lacks owner/reason`);
    }
    continue;
  }
  const floor = floorsDoc.floors[file];
  if (floor === undefined) {
    if (pct < floorsDoc.defaults.newFileMin) {
      failures.push(
        `${file}: ${pct.toFixed(1)}% — new file below the ${floorsDoc.defaults.newFileMin}% minimum ` +
          `(add tests, or an exemption with owner+reason)`,
      );
    }
    continue;
  }
  if (pct < floor) {
    failures.push(
      `${file}: ${pct.toFixed(1)}% regressed below its ratchet floor ${floor}% ` +
        `(coverage only moves up — add tests or regenerate floors with a justification)`,
    );
  }
}

// Stale floors for deleted files are lint noise; report but do not fail.
const stale = Object.keys(floorsDoc.floors).filter((f) => !(f in perFile));
if (stale.length > 0) {
  console.log(`coverage ratchet: ${stale.length} stale floor entries (files gone) — regenerate to clean`);
}

if (failures.length > 0) {
  console.error(`coverage ratchet: ${failures.length} violation(s)\n`);
  for (const f of failures) console.error("  " + f);
  process.exit(1);
}
console.log(`coverage ratchet: clean (${Object.keys(perFile).length} files checked)`);
