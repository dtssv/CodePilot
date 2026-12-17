#!/usr/bin/env node
// Dist-hygiene gate: TypeScript compiles src/x/y.ts → dist/x/y.js mechanically
// (rootDir src, outDir dist), and incremental builds never DELETE outputs —
// so a moved or deleted source leaves its compiled artifact behind. Those
// orphans are not dead weight, they are live hazards: a stale dist module can
// satisfy a runtime probe (existsSync / dynamic import) and resurrect a
// pre-refactor code path, exactly the failure mode behind the detached-
// subagent boot incident (a stale dist/subagent/ tree shadowed the moved
// session entry and ran a schema-incompatible runner until a new spec field
// exposed it).
//
// Zero tolerance: any orphan fails. A stale dist module is not legacy debt to
// manage, it is a live hazard to remove in the same change that moves the source.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const ceiling = 0;

function* walkJs(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walkJs(full);
    else if (entry.endsWith(".js") && !entry.endsWith(".d.ts")) yield full;
  }
}

const stale = [];
const packagesDir = join(root, "packages");
for (const pkg of readdirSync(packagesDir)) {
  const dist = join(packagesDir, pkg, "dist");
  const src = join(packagesDir, pkg, "src");
  if (!existsSync(dist) || !existsSync(src)) continue;
  for (const file of walkJs(dist)) {
    const rel = relative(dist, file);
    const base = rel.slice(0, -3);
    const candidates = [".ts", ".tsx", ".mts"].map((ext) => join(src, base + ext));
    if (!candidates.some((c) => existsSync(c))) {
      stale.push(`${pkg}/dist/${rel}`);
    }
  }
}

if (stale.length > ceiling) {
  console.error(`dist-hygiene: ${stale.length} orphaned dist artifacts exceed the ratchet ceiling ${ceiling}.`);
  console.error("New orphans appeared — a source file moved or was deleted while its compiled output survived.");
  console.error("Remove the orphan or investigate why it still satisfies a runtime probe. First offenders:");
  for (const f of stale.slice(0, 12)) console.error(`  ${f}`);
  process.exit(1);
}
console.log("dist-hygiene: clean (0 orphans)");
