#!/usr/bin/env node
// Internal layering gate for packages/protocol/src. The rules freeze the
// dependency order measured in the tree; they
// exist to stop the two failure modes already seen in this package: handlers
// importing their composition root (the SUPPORTED_MODES inversion, fixed when
// this gate was introduced) and independent islands quietly growing tentacles
// into server internals.
//
// Frozen rules:
//  1. Nothing under server/ imports the composition root server.ts — the
//     composer depends on handlers, never the reverse.
//  2. Nothing in server/, gateway/ or generated/ imports cli/ modules —
//     cli is the top layer.
//  3. gateway/ is an independent island: no imports into server/ at all.
//  4. generated/ stays leaf-ish: no imports of handlers, context, or the
//     composition root (wire type schemas are its one sanctioned dependency).

import { readFileSync, readdirSync, statSync } from "node:fs";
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

const IMPORT_RE = /(?:import|export)[\s\S]{0,200}?from\s+['"](\.[^'"]+)['"]|import\s*\(\s*['"](\.[^'"]+)['"]/g;

function stripJs(p) {
  return p.replace(/\.js$/, "");
}

const violations = [];
let scanned = 0;

for (const file of walk(SRC)) {
  scanned++;
  const rel = relative(SRC, file).replaceAll("\\", "/");
  const text = readFileSync(file, "utf8");
  for (const m of text.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2];
    if (!spec) continue;
    const targetAbs = stripJs(resolve(dirname(file), spec)).replaceAll("\\", "/");
    const target = relative(SRC, targetAbs).replaceAll("\\", "/");
    if (target.startsWith("..")) continue; // outside the package — not this gate's concern

    const inServer = rel.startsWith("server/");
    const inGateway = rel.startsWith("gateway/");
    const inGenerated = rel.startsWith("generated/");
    const targetIsCompositionRoot = target === "server";
    const targetIsCli = target === "cli" || target.startsWith("cli/");
    const targetIsServerTree = target === "server" || target.startsWith("server/");
    const targetIsHandler = target.startsWith("server/handlers/");

    // Rule 1: server/ internals never import the composition root.
    if (inServer && targetIsCompositionRoot) {
      violations.push(`${rel}: imports composition root server.ts (rule 1 — composer direction is one-way)`);
    }
    // Rule 2: server/, gateway/, generated/ never import cli/.
    if ((inServer || inGateway || inGenerated) && targetIsCli) {
      violations.push(`${rel}: imports cli/ module ${target} (rule 2 — cli is the top layer)`);
    }
    // Rule 3: gateway/ is an island — no server/ imports at all.
    if (inGateway && targetIsServerTree) {
      violations.push(`${rel}: gateway island imports server tree ${target} (rule 3)`);
    }
    // Rule 4: generated/ never imports handlers or context or the root.
    if (inGenerated && (targetIsHandler || target === "server/context" || targetIsCompositionRoot)) {
      violations.push(`${rel}: generated leaf imports ${target} (rule 4 — only wire type schemas are sanctioned)`);
    }
  }
}

if (violations.length > 0) {
  console.error(`protocol layering gate: ${violations.length} violation(s)`);
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`protocol layering: clean (${scanned} files, 4 rules)`);
