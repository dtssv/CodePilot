#!/usr/bin/env node
// Per-package test-ownership gate. Every package with src/ must prove its own
// behavior in its own test suite:
//   1. a `test` script exists in package.json;
//   2. the script does not hide behind `--passWithNoTests`;
//   3. at least one test file exists under test/;
//   4. at least one test file imports the package's own source (not only
//      sibling packages or node modules);
//   5. every core test file must transitively import core source
//      (`@codepilot/core` / `packages/core/src`) through local helpers,
//      dynamic imports, mocks, or package imports. Leaf behavior belongs in
//      the leaf package that owns it; only explicitly justified core
//      packaging/infrastructure self-tests may be allowlisted;
//   6. core's share of all package test files is a ratchet: it may only go
//      down. Core tests exist for composition behavior.
// Runs inside check-gates.mjs; fails nonzero with actionable output.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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

// Explicit exceptions to the core-source reachability rule. Each entry must
// name a real file under packages/core/test and explain why the test belongs
// to the composition root despite not importing core source. Keep this list
// empty unless a test checks a packaging/infrastructure artifact owned by core
// itself rather than leaf behavior.
const CORE_TEST_ALLOWLIST = new Map([
  [
    "catalogSeedsSync.test.ts",
    "Cross-package catalog packaging integrity: compares packages/core/catalog/*.json " +
      "(shipped by @codepilot/core) with inlined seed modules in providers/mcp/tools/plugins. " +
      "It exercises no leaf behavior and belongs with the packaged catalog artifact in core.",
  ],
]);

const CODE_EXTENSIONS = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/;

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function loadWorkspacePackageSources(scanRoot) {
  const map = new Map();
  const dir = join(scanRoot, "packages");
  if (!existsSync(dir)) return map;
  for (const entry of readdirSync(dir)) {
    const pkgDir = join(dir, entry);
    if (!statSync(pkgDir).isDirectory()) continue;
    const pkgJson = join(pkgDir, "package.json");
    if (!existsSync(pkgJson)) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(pkgJson, "utf8"));
    } catch {
      continue;
    }
    if (typeof pkg.name !== "string") continue;
    map.set(pkg.name, { dir: pkgDir, exports: pkg.exports });
  }
  return map;
}

function exportSourceTarget(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return null;
  if (typeof value.source === "string") return value.source;
  for (const nested of Object.values(value)) {
    const found = exportSourceTarget(nested);
    if (found) return found;
  }
  return null;
}

function resolvePackageSpecifier(specifier, packages) {
  let matchedName = null;
  for (const name of packages.keys()) {
    if (specifier === name || specifier.startsWith(`${name}/`)) {
      if (matchedName === null || name.length > matchedName.length) matchedName = name;
    }
  }
  if (!matchedName) return null;
  const info = packages.get(matchedName);
  const subpath = specifier === matchedName ? "." : `./${specifier.slice(matchedName.length + 1)}`;
  const entry = info.exports && typeof info.exports === "object" ? info.exports[subpath] : undefined;
  const target = exportSourceTarget(entry);
  if (!target) return null;
  return resolve(info.dir, target);
}

function resolveRelativeFile(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [];
  if (base.endsWith(".js")) {
    candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`);
  }
  if (base.endsWith(".mjs")) {
    candidates.push(`${base.slice(0, -4)}.mts`);
  }
  if (base.endsWith(".cjs")) {
    candidates.push(`${base.slice(0, -4)}.cts`);
  }
  candidates.push(
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.jsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
    join(base, "index.js"),
  );
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Module specifiers in a source file, including static imports/exports,
 * import type, dynamic import(), require(), and vitest mock/importActual
 * calls. A TypeScript parse avoids counting comments or string literals. */
export function extractModuleSpecifiers(filePath, text) {
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") || filePath.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const specs = new Set();
  const addString = (node) => {
    if (node && ts.isStringLiteralLike(node)) specs.add(node.text);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addString(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      addString(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      addString(node.argument.literal);
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (expr.kind === ts.SyntaxKind.ImportKeyword) {
        addString(node.arguments[0]);
      } else if (ts.isIdentifier(expr) && expr.text === "require") {
        addString(node.arguments[0]);
      } else if (ts.isPropertyAccessExpression(expr)) {
        const method = expr.name.text;
        const object = expr.expression;
        const mockCall =
          (ts.isIdentifier(object) && (object.text === "vi" || object.text === "it" || object.text === "test")) ||
          (ts.isPropertyAccessExpression(object) && object.name.text === "vi");
        if (
          mockCall &&
          (method === "mock" ||
            method === "doMock" ||
            method === "unmock" ||
            method === "doUnmock" ||
            method === "importActual" ||
            method === "importMock")
        ) {
          addString(node.arguments[0]);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specs;
}

/** Return the absolute paths of test files whose transitive module graph
 * reaches any file under packages/core/src. Relative helpers, bare workspace
 * package imports, dynamic imports, and mocks all participate. */
export function coreTestFilesTouchingCoreSource(scanRoot, testFiles) {
  const packages = loadWorkspacePackageSources(scanRoot);
  const coreSrcRoot = resolve(scanRoot, "packages", "core", "src");
  const seen = new Set();
  const edges = new Map();
  const stack = testFiles.map((file) => resolve(file));
  while (stack.length > 0) {
    const file = stack.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    if (isInside(coreSrcRoot, file)) {
      edges.set(file, new Set());
      continue;
    }
    if (!CODE_EXTENSIONS.test(file) || !existsSync(file)) {
      edges.set(file, new Set());
      continue;
    }
    const specs = extractModuleSpecifiers(file, readFileSync(file, "utf8"));
    const targets = new Set();
    for (const spec of specs) {
      let target = null;
      if (spec.startsWith(".")) target = resolveRelativeFile(file, spec);
      else if (spec.startsWith("@codepilot/")) target = resolvePackageSpecifier(spec, packages);
      if (!target || !CODE_EXTENSIONS.test(target)) continue;
      targets.add(target);
      if (!seen.has(target)) stack.push(target);
    }
    edges.set(file, targets);
  }

  const reverse = new Map();
  for (const [from, targets] of edges) {
    for (const to of targets) {
      if (!reverse.has(to)) reverse.set(to, []);
      reverse.get(to).push(from);
    }
  }
  const touching = new Set();
  const queue = [];
  for (const file of seen) {
    if (isInside(coreSrcRoot, file)) {
      touching.add(file);
      queue.push(file);
    }
  }
  while (queue.length > 0) {
    const file = queue.pop();
    for (const importer of reverse.get(file) ?? []) {
      if (touching.has(importer)) continue;
      touching.add(importer);
      queue.push(importer);
    }
  }
  return new Set([...touching].filter((file) => testFiles.map((t) => resolve(t)).includes(file)));
}

function auditCoreTestOwnership(core, touching, allowlist) {
  const coreFailures = [];
  const allowlisted = new Set(allowlist.keys());
  for (const file of core.files) {
    const rel = relative(core.dir, file).split("\\").join("/");
    const touchesCore = touching.has(resolve(file));
    if (allowlist.has(rel)) {
      allowlisted.delete(rel);
      if (touchesCore) {
        coreFailures.push(
          `packages/core: stale CORE_TEST_ALLOWLIST entry ${rel} — the test now imports core source; remove the exception`,
        );
      }
      continue;
    }
    if (!touchesCore) {
      coreFailures.push(
        `packages/core/test/${rel}: does not transitively import core source (@codepilot/core or packages/core/src); ` +
          `move it to the leaf package that owns the behavior (or add a justified CORE_TEST_ALLOWLIST entry for a core packaging/infrastructure self-test)`,
      );
    }
  }
  for (const stale of allowlisted) {
    coreFailures.push(`packages/core: CORE_TEST_ALLOWLIST entry ${stale} does not name an existing core test file`);
  }
  return coreFailures;
}

// Self-test: positive fixtures must reach core through each supported edge
// form; leaf-only/comment-only fixtures must stay outside; stale allowlist
// behavior is checked by the real scan below.
{
  const fixtureRoot = mkdtempSync(join(tmpdir(), "package-tests-selftest-"));
  try {
    const write = (rel, content) => {
      const file = join(fixtureRoot, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    };
    write("packages/core/package.json", JSON.stringify({ name: "@codepilot/core", exports: { ".": { source: "./src/index.ts" } } }));
    write("packages/core/src/index.ts", "export const coreValue = 1;\n");
    write("packages/core/src/types.ts", "export type CoreType = string;\n");
    write("packages/leaf/package.json", JSON.stringify({ name: "@codepilot/leaf", exports: { ".": { source: "./src/index.ts" } } }));
    write("packages/leaf/src/index.ts", "export const leafValue = 1;\n");
    write(
      "packages/consumer/package.json",
      JSON.stringify({ name: "@codepilot/consumer", exports: { ".": { source: "./src/index.ts" } } }),
    );
    write("packages/consumer/src/index.ts", 'export { coreValue } from "@codepilot/core";\n');
    write("packages/core/test/helpers/reach.ts", 'export type { CoreType } from "../../src/types.js";\n');
    write("packages/core/test/helpers/leafOnly.ts", 'export { leafValue } from "@codepilot/leaf";\n');

    const cases = {
      "direct.test.ts": ['import { coreValue } from "../src/index.js";', true],
      "helper.test.ts": ['import { h } from "./helpers/h.js";', true],
      "dynamic.test.ts": ['export const load = () => import("../src/index.js");', true],
      "mock.test.ts": ['import { vi } from "vitest";\nvi.mock("../src/index.js", () => ({}));', true],
      "type-import.test.ts": ['export type X = import("../src/types.js").CoreType;', true],
      "package.test.ts": ['import { coreValue } from "@codepilot/core";', true],
      "package-transitive.test.ts": ['import { coreValue } from "@codepilot/consumer";', true],
      "leaf-only.test.ts": ['import { leafValue } from "@codepilot/leaf";', false],
      "leaf-helper.test.ts": ['import { leafValue } from "./helpers/leafOnly.js";', false],
      "comment-only.test.ts": ['// import { coreValue } from "../src/index.js";\nexport const text = "../src/index.js";', false],
    };
    for (const [name, [content]] of Object.entries(cases)) write(`packages/core/test/${name}`, content);
    write("packages/core/test/helpers/h.ts", 'export { coreValue } from "@codepilot/core";\n');
    const testFiles = Object.keys(cases).map((name) => join(fixtureRoot, "packages", "core", "test", name));
    const touching = coreTestFilesTouchingCoreSource(fixtureRoot, testFiles);
    for (const [name, [, expected]] of Object.entries(cases)) {
      const actual = touching.has(resolve(join(fixtureRoot, "packages", "core", "test", name)));
      if (actual !== expected) {
        failures.push(
          `[self-test] core ownership classifier expected ${name} to be ${expected ? "touching" : "not touching"} core source, got ${actual}`,
        );
      }
    }
    const fixtureCoreDir = join(fixtureRoot, "packages", "core", "test");
    const fixtureAudit = auditCoreTestOwnership({ dir: fixtureCoreDir, files: testFiles }, touching, new Map());
    if (!fixtureAudit.some((failure) => failure.includes("leaf-only.test.ts"))) {
      failures.push("[self-test] leaf-only core test fixture was not reported as an ownership violation");
    }
    for (const [name, [, expected]] of Object.entries(cases)) {
      if (expected && fixtureAudit.some((failure) => failure.includes(`/${name}:`))) {
        failures.push(`[self-test] core-importing fixture ${name} was reported as an ownership violation`);
      }
    }
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

const testCounts = new Map();
const testFilesByPackage = new Map();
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
  testFilesByPackage.set(entry, { dir: testDir, files: testFiles, label });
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
      text.includes(`'${pkgName}'`) ||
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

// Core tests must reach core source. Leaf behavior belongs in the owning leaf
// package; stale allowlist entries fail so the exception list cannot rot.
{
  const core = testFilesByPackage.get("core");
  if (core) {
    const touching = coreTestFilesTouchingCoreSource(root, core.files);
    failures.push(...auditCoreTestOwnership(core, touching, CORE_TEST_ALLOWLIST));
  }
}

// Ratchet: core test-file share may only shrink. The baseline is the measured
// share at introduction; lower the constant as leaf coverage grows. To raise
// it you must edit this file deliberately, which makes the increase visible
// in review.
const CORE_SHARE_BASELINE_NUM = 180;
const CORE_SHARE_BASELINE_DEN = 913;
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
    `core share ${((coreCount / totalTests) * 100).toFixed(1)}%, ` +
    `${CORE_TEST_ALLOWLIST.size} allowlisted core self-test${CORE_TEST_ALLOWLIST.size === 1 ? "" : "s"})`,
);
