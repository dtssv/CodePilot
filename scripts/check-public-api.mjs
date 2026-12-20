#!/usr/bin/env node
// Public-API gate: cross-package imports of @codepilot/* must resolve through
// the target package's declared exports map. A deep import into a file the
// package never exported bypasses the owner's chosen surface — the package
// cannot reorganize internals without breaking undeclared consumers, and in
// test resolution the same bypass is what reads stale dist artifacts. The
// exports map is the public API; this gate makes it enforceable.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".d.ts")) yield full;
  }
}

const IMPORT_RE = /(?:import|export)[\s\S]{0,200}?from\s+['"](@codepilot\/[^'"]+)['"]|import\s*\(\s*['"](@codepilot\/[^'"]+)['"]/g;

function loadExportsMaps(scanRoot) {
  const maps = new Map();
  for (const group of ["packages", "apps"]) {
    const base = join(scanRoot, group);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base)) {
      const file = join(base, entry, "package.json");
      if (!existsSync(file)) continue;
      const pkg = JSON.parse(readFileSync(file, "utf8"));
      if (!pkg.name?.startsWith("@codepilot/")) continue;
      maps.set(pkg.name, new Set(Object.keys(pkg.exports ?? {})));
    }
  }
  return maps;
}

/** Normalize an import specifier to the exports-map key form: either "." or
 * "./<sub>" exactly as declared (maps declare with the .js suffix). */
function specifierToExportKey(spec) {
  const slash = spec.indexOf("/", "@codepilot/".length);
  if (slash === -1) return { pkg: spec, key: "." };
  return { pkg: spec.slice(0, slash), key: `./${spec.slice(slash + 1)}` };
}

export function scanPublicApi(scanRoot, scanDirs) {
  const maps = loadExportsMaps(scanRoot);
  const violations = [];
  let scanned = 0;
  for (const dir of scanDirs) {
    if (!existsSync(dir)) continue;
    for (const file of walk(dir)) {
      scanned++;
      const rel = relative(scanRoot, file).replaceAll("\\", "/");
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(IMPORT_RE)) {
        const spec = m[1] ?? m[2];
        if (!spec) continue;
        const { pkg, key } = specifierToExportKey(spec);
        const map = maps.get(pkg);
        if (!map) continue; // not a workspace package (should not happen)
        if (map.size === 0) continue; // no exports map — nothing to enforce against
        if (!map.has(key)) {
          violations.push(`${rel}: imports undeclared subpath "${spec}" (${pkg} exports no "${key}")`);
        }
      }
    }
  }
  return { violations, scanned };
}

function srcAndTestDirs(scanRoot) {
  const dirs = [];
  for (const group of ["packages", "apps"]) {
    const base = join(scanRoot, group);
    if (!existsSync(base)) continue;
    for (const pkg of readdirSync(base)) {
      for (const sub of ["src", "test"]) {
        const d = join(base, pkg, sub);
        if (existsSync(d) && statSync(d).isDirectory()) dirs.push(d);
      }
    }
  }
  return dirs;
}

// Fixture self-test: an undeclared deep import must fire; a declared subpath
// and the barrel must not.
{
  const fixture = mkdtempSync(join(tmpdir(), "public-api-gate-selftest-"));
  try {
    mkdirSync(join(fixture, "packages", "owner"), { recursive: true });
    writeFileSync(
      join(fixture, "packages", "owner", "package.json"),
      JSON.stringify({
        name: "@codepilot/owner",
        exports: { ".": "./dist/index.js", "./public.js": "./dist/public.js" },
      }),
    );
    const consumerSrc = join(fixture, "packages", "consumer", "src");
    mkdirSync(consumerSrc, { recursive: true });
    writeFileSync(join(fixture, "packages", "consumer", "package.json"), JSON.stringify({ name: "@codepilot/consumer", exports: {} }));
    writeFileSync(join(consumerSrc, "bad.ts"), 'import { x } from "@codepilot/owner/internal.js";\n');
    writeFileSync(join(consumerSrc, "good.ts"), 'import { x } from "@codepilot/owner/public.js";\nimport { y } from "@codepilot/owner";\n');
    const { violations } = scanPublicApi(fixture, [consumerSrc]);
    if (!violations.some((v) => v.includes("@codepilot/owner/internal.js"))) {
      console.error("[self-test] undeclared deep import was not reported");
      process.exit(1);
    }
    if (violations.some((v) => v.includes("public.js") || v.includes('imports undeclared subpath "@codepilot/owner"'))) {
      console.error("[self-test] declared subpath or barrel produced a hit");
      process.exit(1);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

const { violations, scanned } = scanPublicApi(root, srcAndTestDirs(root));
if (violations.length > 0) {
  console.error(`public-api gate: ${violations.length} violation(s)`);
  for (const v of violations.slice(0, 30)) console.error(`  ${v}`);
  if (violations.length > 30) console.error(`  … and ${violations.length - 30} more`);
  process.exit(1);
}
console.log(`public-api gate: clean (${scanned} files scanned)`);
