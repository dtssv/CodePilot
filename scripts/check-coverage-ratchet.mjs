#!/usr/bin/env node
// Per-file coverage ratchet: the global 60% threshold stops the average from
// slipping but lets any single file rot to zero. This gate records a per-file
// line-coverage floor and fails when a file drops below its floor — coverage
// only moves up.
//
// Input: packages/*/coverage/coverage-summary.json (json-summary reporter) —
// every package whose coverage run produced a summary is merged into one
// per-file map. Keys are repo-relative paths, so package summaries never
// collide.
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
const floorsPath = join(root, "scripts", "coverage-floors.json");

// Merge every package coverage summary present. Each package's coverage run
// writes its own coverage-summary.json; any subset may exist depending on what
// was run locally, and CI produces the full set before invoking this gate.
import { readdirSync } from "node:fs";
const summaryPaths = [];
for (const top of ["packages", "apps"]) {
  try {
    for (const pkg of readdirSync(join(root, top))) {
      const candidate = join(root, top, pkg, "coverage", "coverage-summary.json");
      if (existsSync(candidate)) summaryPaths.push(candidate);
    }
  } catch {
    /* top-level dir unreadable — handled by the empty check below */
  }
}

if (summaryPaths.length === 0) {
  console.error(
    "no coverage-summary.json found under packages/*/coverage or apps/*/coverage — run the coverage suites first.",
  );
  process.exit(2);
}

// Leaf packages are measured twice: their own suite plus core's cross-package
// tests through the source aliases. Last-writer-wins merging would let the
// thinner per-package measurement erase coverage the cross-package suite
// really reaches — coverage means "some suite covers it", so merge per metric
// by maximum. Totals are identical across measurements of the same source.
const summary = {};
for (const path of summaryPaths) {
  const one = JSON.parse(readFileSync(path, "utf8"));
  for (const [key, entry] of Object.entries(one)) {
    if (key === "total") continue;
    const prev = summary[key];
    if (!prev) {
      summary[key] = entry;
      continue;
    }
    summary[key] = {
      lines: entry.lines.pct > prev.lines.pct ? entry.lines : prev.lines,
      branches: entry.branches.pct > prev.branches.pct ? entry.branches : prev.branches,
      functions: entry.functions.pct > prev.functions.pct ? entry.functions : prev.functions,
      statements: entry.statements.pct > prev.statements.pct ? entry.statements : prev.statements,
    };
  }
}
const floorsDoc = existsSync(floorsPath)
  ? JSON.parse(readFileSync(floorsPath, "utf8"))
  : { defaults: { newFileMin: 60 }, floors: {}, exempt: {} };

const perFile = {};
for (const [path, entry] of Object.entries(summary)) {
  if (path === "total") continue;
  // v8 reports absolute paths; normalize to repo-relative for any measured
  // package (core plus leaf packages measured from source through the vitest
  // resolve aliases). Both trees must be normalized — an absolute key is
  // machine-local, so a floor stored under it silently never matches on any
  // other checkout (CI included).
  const pkgIdx = path.indexOf("packages/");
  const appIdx = path.indexOf("apps/");
  const idx = pkgIdx >= 0 && appIdx >= 0 ? Math.min(pkgIdx, appIdx) : Math.max(pkgIdx, appIdx);
  const rel = idx >= 0 ? path.slice(idx) : path;
  perFile[rel] = {
    pct: entry.lines.pct,
    lineTotal: entry.lines.total,
    branchPct: entry.branches.pct,
    branchTotal: entry.branches.total,
  };
}

function normalizeFloorKeys(table) {
  const out = {};
  for (const [key, value] of Object.entries(table ?? {})) {
    const pkgIdx = key.indexOf("packages/");
    const appIdx = key.indexOf("apps/");
    const idx = pkgIdx >= 0 && appIdx >= 0 ? Math.min(pkgIdx, appIdx) : Math.max(pkgIdx, appIdx);
    const rel = idx >= 0 ? key.slice(idx) : key;
    out[rel] = Math.max(out[rel] ?? 0, value);
  }
  return out;
}

if (process.argv.includes("--write-floors")) {
  const legacyFloors = normalizeFloorKeys(floorsDoc.floors);
  const legacyBranchFloors = normalizeFloorKeys(floorsDoc.branchFloors);
  const floors = {};
  for (const [file, { pct }] of Object.entries(perFile).sort()) {
    // Floor carries a 1-point noise buffer: integration-heavy suites vary
    // run-to-run by fractions of a percent (timing-dependent branch reach),
    // and a gate that fires on measurement jitter trains people to ignore it.
    // Real regressions — deleted tests, new untested logic — move coverage by
    // far more than this. Upward drift is locked in on deliberate regeneration.
    // A regeneration never lowers an existing floor: the ratchet covenant is
    // enforced here rather than left to discipline — lowering a floor requires
    // editing the JSON by hand, which is visible in review.
    const measured = Math.max(0, Math.floor(pct) - 1);
    floors[file] = Math.max(measured, legacyFloors[file] ?? 0);
  }
  const branchFloors = {};
  for (const [file, { branchPct, branchTotal }] of Object.entries(perFile).sort()) {
    if (branchTotal === 0) continue;
    const measured = Math.max(0, Math.floor(branchPct) - 1);
    branchFloors[file] = Math.max(measured, legacyBranchFloors[file] ?? 0);
  }
  const out = { ...floorsDoc, floors, branchFloors };
  writeFileSync(floorsPath, JSON.stringify(out, null, 2) + "\n");
  console.log(`floors written for ${Object.keys(floors).length} files`);
  process.exit(0);
}

const failures = [];
for (const [file, { pct, lineTotal, branchPct, branchTotal }] of Object.entries(perFile)) {
  if (lineTotal === 0) continue;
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
  } else if (pct < floor) {
    failures.push(
      `${file}: ${pct.toFixed(1)}% regressed below its ratchet floor ${floor}% ` +
        `(coverage only moves up — add tests or regenerate floors with a justification)`,
    );
  }
  // Branch dimension: line coverage counts a file tested when a branchless
  // straight line through it ran once; branches catch the half-tested logic
  // (every conditional arm) that lines miss. Files with no branching skip.
  if (branchTotal > 0) {
    const branchFloor = floorsDoc.branchFloors?.[file];
    const branchMin = floorsDoc.defaults.newFileBranchMin ?? 0;
    if (branchFloor === undefined) {
      if (branchMin > 0 && branchPct < branchMin) {
        failures.push(
          `${file}: branches ${branchPct.toFixed(1)}% — new file below the ${branchMin}% branch minimum`,
        );
      }
    } else if (branchPct < branchFloor) {
      failures.push(
        `${file}: branches ${branchPct.toFixed(1)}% regressed below its ratchet floor ${branchFloor}% ` +
          `(coverage only moves up — add tests or regenerate floors with a justification)`,
      );
    }
  }
}

// Stale floors for deleted files are lint noise; report but do not fail.
const stale = Object.keys(floorsDoc.floors).filter((f) => !(f in perFile));
if (stale.length > 0) {
  console.log(`coverage ratchet: ${stale.length} stale floor entries (files gone) — regenerate to clean`);
}

// Mass staleness is not lint noise: a missing or truncated package summary
// silently unenforces every floor in it while the gate stays green (755→245
// files observed when a coverage run overwrote the reporter list). A handful
// of stale entries is normal file-deletion noise; a large share means the
// measurement input collapsed — fail loudly.
const totalFloors = Object.keys(floorsDoc.floors).length;
if (totalFloors > 0 && stale.length > totalFloors * 0.2) {
  failures.push(
    `${stale.length}/${totalFloors} floor entries are stale — coverage measurement input collapsed (missing package summary?); regenerate floors only after a full coverage run`,
  );
}

if (failures.length > 0) {
  console.error(`coverage ratchet: ${failures.length} violation(s)\n`);
  for (const f of failures) console.error("  " + f);
  process.exit(1);
}
console.log(`coverage ratchet: clean (${Object.keys(perFile).length} files checked)`);
