#!/usr/bin/env node
// Internal layering gate for packages/protocol/src. The rules freeze the
// dependency order measured in the tree; they exist to stop handlers importing
// their composition root and independent islands growing back into server
// internals.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(root, "packages/protocol/src");

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".") || entry === "node_modules") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (entry.endsWith(".ts")) yield full;
  }
}

const IMPORT_RE = /(?:import|export)[\s\S]{0,200}?from\s+['"](\.[^'"]+)['"]|import\s*\(\s*['"](\.[^'"]+)['"]|import\s*['"](\.[^'"]+)['"]/g;

function stripJs(p) {
  return p.replace(/\.js$/, "");
}

export function scanProtocolLayers(srcRoot) {
  const violations = [];
  let scanned = 0;
  for (const file of walk(srcRoot)) {
    scanned++;
    const rel = relative(srcRoot, file).replaceAll("\\", "/");
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec) continue;
      const targetAbs = stripJs(resolve(dirname(file), spec)).replaceAll("\\", "/");
      const target = relative(srcRoot, targetAbs).replaceAll("\\", "/");
      if (target.startsWith("..")) continue;

      const inServer = rel.startsWith("server/");
      const inGateway = rel.startsWith("gateway/");
      const inGenerated = rel.startsWith("generated/");
      const targetIsCompositionRoot = target === "server";
      const targetIsCli = target === "cli" || target.startsWith("cli/");
      const targetIsServerTree = target === "server" || target.startsWith("server/");
      const targetIsHandler = target.startsWith("server/handlers/");

      if (inServer && targetIsCompositionRoot) {
        violations.push(`${rel}: imports composition root server.ts (rule 1 — composer direction is one-way)`);
      }
      if ((inServer || inGateway || inGenerated) && targetIsCli) {
        violations.push(`${rel}: imports cli/ module ${target} (rule 2 — cli is the top layer)`);
      }
      if (inGateway && targetIsServerTree) {
        violations.push(`${rel}: gateway island imports server tree ${target} (rule 3)`);
      }
      if (inGenerated && (targetIsHandler || target === "server/context" || targetIsCompositionRoot)) {
        violations.push(`${rel}: generated leaf imports ${target} (rule 4 — only wire type schemas are sanctioned)`);
      }
    }
  }
  return { violations, scanned };
}

function selfTest() {
  const fixture = mkdtempSync(join(tmpdir(), "protocol-layers-"));
  try {
    const src = join(fixture, "src");
    for (const dir of ["server/handlers", "gateway", "generated", "cli"]) {
      mkdirSync(join(src, dir), { recursive: true });
    }
    writeFileSync(join(src, "server", "rootward.ts"), 'import "../server.js";\n');
    writeFileSync(join(src, "server", "cliward.ts"), 'import "../cli/x.js";\n');
    writeFileSync(join(src, "gateway", "serverward.ts"), 'import "../server/context.js";\n');
    writeFileSync(join(src, "generated", "handlerward.ts"), 'import "../server/handlers/h.js";\n');
    writeFileSync(join(src, "server", "clean.ts"), 'import "./other.js";\n');
    const hits = scanProtocolLayers(src).violations;
    for (const marker of ["server/rootward.ts", "server/cliward.ts", "gateway/serverward.ts", "generated/handlerward.ts"]) {
      if (!hits.some((hit) => hit.startsWith(`${marker}:`))) {
        throw new Error(`protocol-layer self-test missed ${marker}: ${hits.join("; ")}`);
      }
    }
    if (hits.some((hit) => hit.startsWith("server/clean.ts:"))) {
      throw new Error("protocol-layer self-test clean control produced a hit");
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

selfTest();
const { violations, scanned } = scanProtocolLayers(SRC);
if (violations.length > 0) {
  console.error(`protocol layering gate: ${violations.length} violation(s)`);
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`protocol layering: clean (${scanned} files, 4 rules)`);
