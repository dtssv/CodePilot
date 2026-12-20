#!/usr/bin/env node
// Large-file whitelist gate. Files over LARGE_FILE_LINES in any package src/
// tree must be explicitly whitelisted in scripts/large-files-whitelist.json;
// the whitelist is a plain set of paths — not a line-count ratchet, so a
// whitelisted file may grow or shrink freely. The anti-regression signal is:
//   1. a NEW file crossing the threshold fails the gate until deliberately
//      whitelisted (splitting is the intended response, whitelisting the
//      documented exception);
//   2. a whitelist entry whose file dropped back under the threshold (or no
//      longer exists) goes stale and fails the gate, so the list always
//      reflects reality rather than accumulating permanent exceptions.
// Generated code is excluded — it is not hand-maintained structure.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
export const LARGE_FILE_LINES = 1000;
const WHITELIST_PATH = join(root, "scripts", "large-files-whitelist.json");

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".d.ts")) yield full;
  }
}

export function scanLargeFiles(scanRoots, scanRoot, threshold = LARGE_FILE_LINES) {
  const large = new Map();
  for (const srcDir of scanRoots) {
    if (!existsSync(srcDir)) continue;
    for (const file of walk(srcDir)) {
      const rel = relative(scanRoot, file).split("\\").join("/");
      if (rel.includes("/generated/")) continue;
      const lines = readFileSync(file, "utf8").split("\n").length;
      if (lines > threshold) large.set(rel, lines);
    }
  }
  return large;
}

function srcRoots(base) {
  const roots = [];
  for (const top of ["packages", "apps"]) {
    const topDir = join(base, top);
    if (!existsSync(topDir)) continue;
    for (const pkg of readdirSync(topDir)) {
      const src = join(topDir, pkg, "src");
      if (existsSync(src) && statSync(src).isDirectory()) roots.push(src);
    }
  }
  return roots;
}

// Fixture self-test: the scanner must fire on a hand-made oversized file and
// stay silent on an under-threshold control — a gate that cannot prove it
// fires is noise.
{
  const fixture = mkdtempSync(join(tmpdir(), "file-size-gate-selftest-"));
  try {
    const srcDir = join(fixture, "packages", "fake", "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "big.ts"), "x\n".repeat(LARGE_FILE_LINES + 5));
    writeFileSync(join(srcDir, "small.ts"), "x\n".repeat(10));
    const hits = scanLargeFiles([srcDir], fixture);
    if (!hits.has("packages/fake/src/big.ts")) {
      console.error("[self-test] scanner did not fire on an oversized fixture file");
      process.exit(1);
    }
    if (hits.has("packages/fake/src/small.ts")) {
      console.error("[self-test] scanner fired on an under-threshold control file");
      process.exit(1);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

const whitelist = new Set(JSON.parse(readFileSync(WHITELIST_PATH, "utf8")));
const large = scanLargeFiles(srcRoots(root), root);
const failures = [];

for (const [rel, lines] of large) {
  if (!whitelist.has(rel)) {
    failures.push(
      `${rel} is ${lines} lines (>${LARGE_FILE_LINES}) and not whitelisted. ` +
        `Split it by responsibility, or — only if it is genuinely cohesive — ` +
        `add it to scripts/large-files-whitelist.json as a documented exception.`,
    );
  }
}
for (const entry of whitelist) {
  if (!large.has(entry)) {
    failures.push(
      `stale whitelist entry: ${entry} is no longer over ${LARGE_FILE_LINES} lines ` +
        `(or no longer exists) — remove it from scripts/large-files-whitelist.json.`,
    );
  }
}

if (failures.length > 0) {
  console.error(`large-file gate failures:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log(`large-file gate: clean (${whitelist.size} whitelisted, threshold ${LARGE_FILE_LINES})`);
