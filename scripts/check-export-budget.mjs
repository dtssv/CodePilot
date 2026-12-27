#!/usr/bin/env node
// Public surface gate: every workspace package records how many subpath
// exports it declares, and every declared subpath must have a consumer outside
// its owning package. A package may shrink its surface freely; adding a new
// subpath (or a new package) requires a deliberate baseline update in review,
// and tests/scripts cannot justify exporting a file just because they import
// the package's own public name.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_PATH = join(root, "scripts", "export-budget-baseline.json");

const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", ".cache", ".next", ".turbo", "target", ".gradle", ".git"]);
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (entry.startsWith(".") && entry !== ".github") continue;
      yield* walk(full);
    } else if (SOURCE_FILE.test(entry) && !entry.endsWith(".d.ts")) {
      yield full;
    }
  }
}

function workspacePackages(scanRoot) {
  const out = [];
  for (const group of ["packages", "apps"]) {
    const base = join(scanRoot, group);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base)) {
      if (entry.startsWith(".")) continue;
      const pj = join(base, entry, "package.json");
      if (!existsSync(pj) || !statSync(pj).isFile()) continue;
      const pkg = JSON.parse(readFileSync(pj, "utf8"));
      if (!pkg.name) continue;
      out.push({ name: pkg.name, dir: entry, rootRel: `${group}/${entry}`, pkg });
    }
  }
  return out;
}

function subpathCount(pkg) {
  const exports = pkg.exports && typeof pkg.exports === "object" ? Object.keys(pkg.exports) : [];
  return exports.filter((k) => k !== "." && k !== "./package.json").length;
}

function counts(scanRoot = root) {
  const out = {};
  for (const p of workspacePackages(scanRoot)) out[p.name] = subpathCount(p.pkg);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function ownerDirOf(rel) {
  const match = rel.match(/^(?:packages|apps)\/([^/]+)\//);
  return match ? match[1] : null;
}

/** Static consumers of every declared subpath: a subpath key is externally
 * used only when a file outside the owning package imports it. */
function scanUsage(scanRoot, packages) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const externalUsed = new Set();
  const selfUsed = new Set();
  for (const group of ["packages", "apps", "scripts"]) {
    const base = join(scanRoot, group);
    if (!existsSync(base)) continue;
    for (const file of walk(base)) {
      const rel = relative(scanRoot, file).split("\\").join("/");
      if (rel.includes("/resources/")) continue;
      const text = readFileSync(file, "utf8");
      if (!text.includes("@codepilot/")) continue;
      for (const { fileName: spec } of ts.preProcessFile(text, true, true).importedFiles) {
        if (!spec.startsWith("@codepilot/")) continue;
        for (const p of byName.values()) {
          if (!spec.startsWith(`${p.name}/`)) continue;
          const key = `./${spec.slice(p.name.length + 1)}`;
          if (key === "./package.json" || !p.pkg.exports || !(key in p.pkg.exports)) break;
          const id = `${p.name}\0${key}`;
          if (ownerDirOf(rel) === p.dir) selfUsed.add(id);
          else externalUsed.add(id);
          break;
        }
      }
    }
  }
  return { externalUsed, selfUsed };
}

function findUnusedExports(scanRoot = root) {
  const packages = workspacePackages(scanRoot);
  const { externalUsed, selfUsed } = scanUsage(scanRoot, packages);
  const violations = [];
  for (const p of packages) {
    const exports = p.pkg.exports && typeof p.pkg.exports === "object" ? p.pkg.exports : {};
    for (const key of Object.keys(exports)) {
      if (key === "." || key === "./package.json") continue;
      const id = `${p.name}\0${key}`;
      if (externalUsed.has(id)) continue;
      const label = `${p.name}/${key.slice(2)}`;
      violations.push(
        selfUsed.has(id)
          ? `${label}: subpath is only imported inside its own package — use a relative source import instead`
          : `${label}: exported subpath has no consumer outside its package — remove it or add a real consumer`,
      );
    }
  }
  return violations;
}

function selfTest() {
  const fixture = mkdtempSync(join(tmpdir(), "export-budget-gate-selftest-"));
  try {
    mkdirSync(join(fixture, "packages", "owner", "src"), { recursive: true });
    mkdirSync(join(fixture, "packages", "owner", "test"), { recursive: true });
    writeFileSync(
      join(fixture, "packages", "owner", "package.json"),
      JSON.stringify({
        name: "@codepilot/owner",
        exports: {
          ".": "./dist/index.js",
          "./used.js": "./dist/used.js",
          "./unused.js": "./dist/unused.js",
          "./commented.js": "./dist/commented.js",
          "./self.js": "./dist/self.js",
          "./package.json": "./package.json",
        },
      }),
    );
    writeFileSync(
      join(fixture, "packages", "owner", "test", "self.test.ts"),
      'import { x } from "@codepilot/owner/self.js";\n// import { y } from "@codepilot/owner/commented.js";\n',
    );
    const consumerSrc = join(fixture, "packages", "consumer", "src");
    mkdirSync(consumerSrc, { recursive: true });
    writeFileSync(join(fixture, "packages", "consumer", "package.json"), JSON.stringify({ name: "@codepilot/consumer", exports: {} }));
    writeFileSync(
      join(consumerSrc, "used.ts"),
      'import { u } from "@codepilot/owner/used.js";\nexport const v = import("@codepilot/owner/used.js");\n',
    );
    const violations = findUnusedExports(fixture);
    const errors = [];
    if (!violations.some((v) => v.includes("@codepilot/owner/unused.js"))) {
      errors.push("unused subpath was not reported");
    }
    if (!violations.some((v) => v.includes("@codepilot/owner/commented.js"))) {
      errors.push("comment-only mention was treated as a consumer");
    }
    if (!violations.some((v) => v.includes("@codepilot/owner/self.js") && v.includes("only imported inside its own package"))) {
      errors.push("self-only subpath was not reported");
    }
    if (violations.some((v) => v.includes("@codepilot/owner/used.js"))) {
      errors.push("externally imported subpath was reported as unused");
    }
    if (errors.length > 0) {
      console.error(`[self-test] ${errors.join("; ")}`);
      process.exit(1);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  selfTest();
  const current = counts();
  if (process.argv.includes("--update")) {
    writeFileSync(BASELINE_PATH, JSON.stringify(current, null, 2) + "\n");
    console.log(`export budget updated (${Object.values(current).reduce((a, b) => a + b, 0)} subpaths in ${Object.keys(current).length} packages)`);
    process.exit(0);
  }
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  const failures = [];
  for (const [name, count] of Object.entries(current)) {
    if (!(name in baseline)) {
      failures.push(`${name}: new workspace package has no export budget entry (${count} subpaths)`);
    } else if (count > baseline[name]) {
      failures.push(`${name}: exports grew ${baseline[name]} -> ${count}; keep only justified subpaths or update the baseline deliberately`);
    } else if (count < baseline[name]) {
      failures.push(`${name}: exports shrank ${baseline[name]} -> ${count}; run node scripts/check-export-budget.mjs --update to tighten the budget`);
    }
  }
  for (const name of Object.keys(baseline)) {
    if (!(name in current)) failures.push(`baseline entry ${name} no longer exists — run --update`);
  }
  failures.push(...findUnusedExports());
  if (failures.length > 0) {
    console.error(`export budget gate violations:\n  - ${failures.join("\n  - ")}`);
    process.exit(1);
  }
  console.log(`export budget: clean (${Object.values(current).reduce((a, b) => a + b, 0)} subpaths in ${Object.keys(current).length} packages)`);
}
