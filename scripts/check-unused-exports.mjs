// Unused-export ratchet for packages/core: an export whose name never appears
// outside its defining file anywhere in the monorepo is dead surface. The
// ratchet pins the current inventory in scripts/unused-exports-baseline.json —
// the count may decrease (cleanup) but never increase: a NEW dead export fails
// the gate. Entrypoint files (package public API) are exempt — their surface
// is governed by check-public-surface.mjs, not by import counting.
//
// Method: name-presence scanning, deliberately conservative. A name counts as
// used if it appears as a word anywhere outside its own file — dynamic
// imports, string references in tests and re-export barrels all count. False
// positives are therefore rare; false negatives (a name that collides with an
// unrelated identifier) are the accepted conservative direction.

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = join(root, "scripts", "unused-exports-baseline.json");
const SCAN_ROOTS = ["packages/contracts/src", "packages/paths/src", "packages/session-store/src", "packages/core/src", "packages/protocol/src", "packages/sdk/src"];
const REFERENCE_ROOTS = [
  "packages/contracts/src",
  "packages/paths/src",
  "packages/session-store/src",
  "packages/trust/src",
  "packages/sandbox/src",
  "packages/permissions/src",
  "packages/providers/src",
  "packages/context/src",
  "packages/telemetry/src",
  "packages/hooks/src",
  "packages/workspace/src",
  "packages/mcp/src",
  "packages/environment/src",
  "packages/gitops/src",
  "packages/memory/src",
  "packages/skills/src",
  "packages/system-prompt/src",
  "packages/toolkernel/src",
  "packages/agentkernel/src",
  "packages/tools/src",
  "packages/subagent/src",
  "packages/plugins/src",
  "packages/core/src",
  "packages/protocol/src",
  "packages/sdk/src",
  "packages/core/test",
  "packages/protocol/test",
  "packages/sdk/test",
  "apps/tui/src",
  "apps/web/src",
  "apps/desktop/src",
  "apps/vscode/src",
  "apps/idea/src",
];
// Public API surface — governed by the surface gate, exempt here.
const ENTRYPOINT_RE = /(^|\/)index\.ts$|(^|\/)types\.ts$/;

function walk(dir, { includeTests = false } = {}) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (e === "node_modules" || e === "dist" || e.startsWith(".")) continue;
      out.push(...walk(p, { includeTests }));
    } else if (/\.tsx?$/.test(e) && !e.endsWith(".d.ts")) {
      // Test files never count as export-scan targets, but they ARE legitimate
      // reference sources — test-only helpers exist by design.
      if (e.endsWith(".test.ts") && !includeTests) continue;
      out.push(p);
    }
  }
  return out;
}

/** Exported names in one file: `export const/fn/class/type/interface/enum X`
 * and `export { a, b as c }` specifiers (the exported alias counts). */
function exportsOf(src) {
  const names = [];
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:const|function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    names.push(m[1]);
  }
  for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(",")) {
      const spec = part.trim().replace(/^type\s+/, "");
      if (!spec) continue;
      const alias = spec.match(/\bas\s+([A-Za-z_$][\w$]*)$/);
      const name = alias ? alias[1] : spec.match(/^([A-Za-z_$][\w$]*)$/)?.[1];
      if (name) names.push(name);
    }
  }
  return names;
}

// Symbols published through `export *` barrels are invisible to textual
// scanning but are deliberate public API — the surface gate owns them.
// Exempt anything in the public-surface baseline from dead classification.
function publicSurfaceNames() {
  const p = join(root, "scripts", "public-surface-baseline.json");
  if (!existsSync(p)) return new Set();
  const data = JSON.parse(readFileSync(p, "utf8"));
  // Per-package dict keyed by export name.
  return new Set(Object.values(data).flatMap((pkg) => Object.keys(pkg)));
}

function collect() {
  const scanFiles = SCAN_ROOTS.flatMap((r) => walk(join(root, r)));
  const refFiles = [...new Set(REFERENCE_ROOTS.flatMap((r) => walk(join(root, r), { includeTests: true })))];
  const refContent = new Map(refFiles.map((f) => [f, readFileSync(f, "utf8")]));
  const dead = [];
  for (const file of scanFiles) {
    const rel = relative(root, file);
    if (ENTRYPOINT_RE.test(rel)) continue;
    const src = readFileSync(file, "utf8");
    for (const name of exportsOf(src)) {
      if (publicSurfaceNames().has(name)) continue;
      if (name.length < 4) continue; // short names collide too often to scan honestly
      const re = new RegExp(`\\b${name.replace(/[$]/g, "\\$")}\\b`);
      let used = false;
      for (const [rf, content] of refContent) {
        if (rf === file) continue;
        if (re.test(content)) {
          used = true;
          break;
        }
      }
      if (!used) dead.push(`${rel}#${name}`);
    }
  }
  return dead.sort();
}

const update = process.argv.includes("--update");
const dead = collect();

if (update) {
  writeFileSync(BASELINE, JSON.stringify(dead, null, 2) + "\n");
  console.log(`unused-exports baseline updated (${dead.length} pinned)`);
  process.exit(0);
}

// Missing baseline means zero tolerance — the inventory was burned to zero
// and the file removed deliberately; regeneration re-creates it only if a
// nonzero inventory is ever re-pinned intentionally.
const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : [];
const baseSet = new Set(baseline);
const newDead = dead.filter((d) => !baseSet.has(d));
const cleaned = baseline.filter((b) => !dead.includes(b));

if (newDead.length > 0) {
  console.error(
    `unused-export ratchet: ${newDead.length} NEW dead export(s) — remove them or use them:\n  ${newDead.join("\n  ")}\n` +
      `(baseline pins ${baseline.length}; ${cleaned.length} cleaned since baseline — rerun --update to bank progress)`,
  );
  process.exit(1);
}
console.log(
  `unused exports: ratchet clean (${dead.length}/${baseline.length} pinned dead, ${cleaned.length} cleaned unbanked)`,
);
