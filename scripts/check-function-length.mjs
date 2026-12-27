#!/usr/bin/env node
// Function-length ratchet. Handwritten functions must stay at or below
// FUNCTION_MAX_LINES; generated sources and pure data tables are excluded.
// The baseline records the current offenders per file. It may only shrink:
// a new or grown offender fails, and the baseline must be lowered after a
// split so the ceiling ratchets down instead of accumulating exemptions.

import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("..", import.meta.url));
export const FUNCTION_MAX_LINES = 200;
const BASELINE_PATH = join(root, "scripts", "function-length-baseline.json");

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "generated") continue;
      yield* walk(full);
    } else if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".d.ts") && !entry.includes(".generated.")) {
      yield full;
    }
  }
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

export function scanLongFunctions(roots, scanRoot, maxLines = FUNCTION_MAX_LINES) {
  const counts = new Map();
  const details = [];
  for (const dir of roots) {
    for (const file of walk(dir)) {
      const text = readFileSync(file, "utf8");
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const hits = [];
      const visit = (node) => {
        if (
          ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isGetAccessorDeclaration(node) ||
          ts.isSetAccessorDeclaration(node) ||
          ts.isConstructorDeclaration(node)
        ) {
          const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
          const length = end - start + 1;
          if (length > maxLines) {
            hits.push({ line: start, length, name: node.name?.getText?.(sf) ?? "(anonymous)" });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      if (hits.length > 0) {
        const rel = relative(scanRoot, file).split("\\").join("/");
        counts.set(rel, hits.length);
        details.push({ file: rel, hits });
      }
    }
  }
  return { counts, details };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Fixture self-test: an over-long function fires, an under-threshold control does not.
  {
    const fixture = mkdtempSync(join(tmpdir(), "function-length-gate-selftest-"));
    try {
      const srcDir = join(fixture, "packages", "fake", "src");
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, "long.ts"), `function long() {\n${"  return 1;\n".repeat(FUNCTION_MAX_LINES + 5)}}\n`);
      writeFileSync(join(srcDir, "short.ts"), `function short() {\n  return 1;\n}\n`);
      const { counts } = scanLongFunctions([srcDir], fixture);
      if (!counts.has("packages/fake/src/long.ts")) {
        console.error("[self-test] scanner did not fire on an over-long fixture function");
        process.exit(1);
      }
      if (counts.has("packages/fake/src/short.ts")) {
        console.error("[self-test] scanner fired on an under-threshold control function");
        process.exit(1);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }

  const { counts, details } = scanLongFunctions(srcRoots(root), root);
  if (process.argv.includes("--update")) {
    const sorted = Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(BASELINE_PATH, JSON.stringify(sorted, null, 2) + "\n");
    console.log(`function-length baseline updated (${Object.values(sorted).reduce((a, b) => a + b, 0)} offenders in ${Object.keys(sorted).length} files)`);
    process.exit(0);
  }

  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  const failures = [];
  for (const [file, count] of counts) {
    const allowed = baseline[file] ?? 0;
    if (count > allowed) {
      const names = (details.find((d) => d.file === file)?.hits ?? []).map((h) => `${h.name}@${h.line} (${h.length})`);
      failures.push(`${file} has ${count} function(s) over ${FUNCTION_MAX_LINES} lines (baseline ${allowed}): ${names.join(", ")}`);
    }
  }
  for (const [file, allowed] of Object.entries(baseline)) {
    if (!counts.has(file)) {
      failures.push(`baseline entry ${file} (${allowed}) is stale — run node scripts/check-function-length.mjs --update after reducing long functions`);
    } else if (counts.get(file) < allowed) {
      failures.push(`${file} improved (${allowed} -> ${counts.get(file)}) — run node scripts/check-function-length.mjs --update to tighten the ratchet`);
    }
  }
  if (failures.length > 0) {
    console.error(`function-length gate failures:\n  - ${failures.join("\n  - ")}`);
    process.exit(1);
  }
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  console.log(`function-length gate: clean (${total} baseline offenders, max ${FUNCTION_MAX_LINES} lines)`);
}
