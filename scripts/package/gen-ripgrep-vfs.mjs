#!/usr/bin/env node
/**
 * Generate the ripgrep VFS module so the target-specific @vscode/ripgrep
 * binary embeds in the Bun-compiled binary. Mirrors gen-shell-wasm-vfs.mjs:
 * `with { type: "file" }` imports make Bun's compile embed the bytes; the
 * runtime extracts them to a private temp path and verifies the pinned SHA-256.
 *
 * Writes the COMPILED output `packages/tools/dist/ripgrepVfs.generated.js`,
 * overwriting the empty one `tsc` produced — after tsc, before each Bun compile.
 *
 * Usage: node scripts/package/gen-ripgrep-vfs.mjs --target darwin-arm64
 *
 * Target packages are platform-specific optional dependencies of
 * @vscode/ripgrep. A cross-compiled target (e.g. darwin-x64 built on an arm64
 * runner) needs its `@vscode/ripgrep-darwin-x64` package installed separately
 * (`npm install --force`); `CODEPILOT_RIPGREP_TARGETS_DIR` may point at an npm
 * prefix containing it.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { REPO_ROOT, log } from "./_util.mjs";

const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"];

function parseTarget(argv) {
  const idx = argv.indexOf("--target");
  const target = idx >= 0 ? argv[idx + 1] : process.env.CODEPILOT_RIPGREP_TARGET;
  if (!target) {
    throw new Error(`--target <platform-arch> is required (one of: ${TARGETS.join(", ")})`);
  }
  if (!TARGETS.includes(target)) {
    throw new Error(`unsupported ripgrep target ${target}; expected one of: ${TARGETS.join(", ")}`);
  }
  return target;
}

function loadShaTable() {
  // Single source of truth: parse the pinned hash table from the TS source
  // (loading dist/grepRipgrep.js would evaluate the currently populated VFS,
  // whose `with { type: "file" }` import Node cannot load between targets).
  const sourceFile = join(REPO_ROOT, "packages", "tools", "src", "grepRipgrep.ts");
  const source = readFileSync(sourceFile, "utf8");
  const match = /export const RG_BINARY_SHA256[^=]*=\s*\{([\s\S]*?)\};/.exec(source);
  if (!match) throw new Error(`cannot parse RG_BINARY_SHA256 from ${sourceFile}`);
  const table = {};
  for (const entry of match[1].matchAll(/"([^"]+)":\s*"([a-f0-9]{64})"/g)) {
    table[entry[1]] = entry[2];
  }
  if (Object.keys(table).length === 0) {
    throw new Error(`RG_BINARY_SHA256 in ${sourceFile} contains no target hashes`);
  }
  return table;
}

function resolveTargetBinary(target) {
  const binaryName = target.startsWith("win32-") ? "rg.exe" : "rg";
  const packageName = `@vscode/ripgrep-${target}`;
  const candidates = [];

  const explicit = process.env.CODEPILOT_RIPGREP_BINARY;
  if (explicit) candidates.push(resolve(explicit));

  // Resolve through @vscode/ripgrep's own dependency tree (it owns the
  // platform optionalDependencies in pnpm's isolated layout).
  try {
    const toolsRequire = createRequire(join(REPO_ROOT, "packages", "tools", "package.json"));
    const rgEntry = toolsRequire.resolve("@vscode/ripgrep");
    const rgRequire = createRequire(rgEntry);
    try {
      candidates.push(rgRequire.resolve(`${packageName}/bin/${binaryName}`));
    } catch {
      /* cross-target package is not installed next to the host package */
    }
  } catch {
    /* @vscode/ripgrep itself is not installed */
  }

  // An explicit npm prefix installed by CI (or by a local cross-build).
  const extraDirs = [
    process.env.CODEPILOT_RIPGREP_TARGETS_DIR,
    process.env.NPM_CONFIG_PREFIX,
  ].filter(Boolean);
  for (const base of extraDirs) {
    candidates.push(join(base, "node_modules", "@vscode", `ripgrep-${target}`, "bin", binaryName));
    candidates.push(join(base, "@vscode", `ripgrep-${target}`, "bin", binaryName));
    candidates.push(join(base, `ripgrep-${target}`, "bin", binaryName));
  }

  // pnpm store layout, in case the target optional package was installed.
  const pnpmRoot = join(REPO_ROOT, "node_modules", ".pnpm");
  if (existsSync(pnpmRoot)) {
    for (const entry of readdirSync(pnpmRoot)) {
      if (!entry.startsWith(`@vscode+ripgrep-${target}@`)) continue;
      candidates.push(
        join(pnpmRoot, entry, "node_modules", "@vscode", `ripgrep-${target}`, "bin", binaryName),
      );
    }
  }

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error(
    `cannot locate ${packageName} binary (${binaryName}) for target ${target}. ` +
      `Install ${packageName}@1.18.0 for cross-target packaging, e.g. ` +
      `\`npm install --prefix "$RUNNER_TEMP/rg-targets" --no-package-lock --no-save --force ${packageName}@1.18.0\` ` +
      `and set CODEPILOT_RIPGREP_TARGETS_DIR="$RUNNER_TEMP/rg-targets", ` +
      `or set CODEPILOT_RIPGREP_BINARY to the binary path.`,
  );
}

function toPosix(p) {
  return p.split(sep).join("/");
}

async function main() {
  const target = parseTarget(process.argv.slice(2));
  const shaTable = await loadShaTable();
  const expected = shaTable[target];
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error(`no pinned SHA-256 for ripgrep target ${target}`);
  }
  const binaryPath = resolveTargetBinary(target);
  const bytes = readFileSync(binaryPath);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `ripgrep binary SHA-256 mismatch for ${target}: expected ${expected}, got ${actual} (${binaryPath})`,
    );
  }

  const toolsDist = join(REPO_ROOT, "packages", "tools", "dist");
  const outFile = join(toolsDist, "ripgrepVfs.generated.js");
  const importPath = "./" + toPosix(relative(toolsDist, binaryPath));
  const body = `// AUTO-GENERATED — do not edit by hand.
// Generated by scripts/package/gen-ripgrep-vfs.mjs for ${target} — the binary
// embeds in the Bun-compiled binary via \`with { type: "file" }\`.

import ripgrepFile from ${JSON.stringify(importPath)} with { type: "file" };

export const ripgrepVfs = {
  ${JSON.stringify(target)}: { path: ripgrepFile, sha256: ${JSON.stringify(expected)} },
};
`;
  writeFileSync(outFile, body);
  log(`ripgrep VFS (${target}) → ${outFile}`);
}

try {
  await main();
} catch (err) {
  console.error(`[gen-ripgrep-vfs] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
