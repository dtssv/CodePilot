#!/usr/bin/env node
// Dist-hygiene gate: TypeScript compiles src/x/y.ts → dist/x/y.js mechanically
// (rootDir src, outDir dist), and incremental builds never DELETE outputs —
// so a moved or deleted source leaves its compiled artifact behind. Those
// orphans are not dead weight, they are live hazards: a stale dist module can
// satisfy a runtime probe (existsSync / dynamic import) and resurrect a
// pre-refactor code path.
//
// Zero tolerance: any orphan fails. A stale dist module is not legacy debt to
// manage, it is a live hazard to remove in the same change that moves the source.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;

function* walkJs(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walkJs(full);
    else if (entry.endsWith(".js") && !entry.endsWith(".d.ts")) yield full;
  }
}

export function findOrphanedDistArtifacts(treeRoot) {
  const stale = [];
  const packagesDir = join(treeRoot, "packages");
  if (!existsSync(packagesDir)) return stale;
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
  return stale;
}

function selfTest() {
  const fixture = mkdtempSync(join(tmpdir(), "dist-hygiene-"));
  try {
    const pkg = join(fixture, "packages", "sample");
    mkdirSync(join(pkg, "src"), { recursive: true });
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "src", "kept.ts"), "export {};\n");
    writeFileSync(join(pkg, "dist", "kept.js"), "export {};\n");
    writeFileSync(join(pkg, "dist", "orphan.js"), "export {};\n");
    const hits = findOrphanedDistArtifacts(fixture);
    if (hits.join(",") !== "sample/dist/orphan.js") {
      throw new Error(`dist-hygiene self-test did not isolate the orphan: ${hits.join(",")}`);
    }
    rmSync(join(pkg, "dist", "orphan.js"));
    if (findOrphanedDistArtifacts(fixture).length !== 0) {
      throw new Error("dist-hygiene self-test clean fixture still produced a hit");
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

selfTest();
const stale = findOrphanedDistArtifacts(root);
if (stale.length > 0) {
  console.error("dist-hygiene: orphaned dist artifacts found.");
  console.error("A source file moved or was deleted while its compiled output survived.");
  console.error("Remove the orphan or investigate why it still satisfies a runtime probe. First offenders:");
  for (const f of stale.slice(0, 12)) console.error(`  ${f}`);
  process.exit(1);
}
console.log("dist-hygiene: clean (0 orphans)");
