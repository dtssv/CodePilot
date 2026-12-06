#!/usr/bin/env node
// Engineering quality gates: dependency/import layering and file-size budgets.
// Runs in CI next to biome; fails nonzero with actionable output.
//
// Gates are declarative, every escape hatch is an explicit budget entry with
// owner + reason, and size budgets ratchet — the ceiling records today's size
// so files can shrink but never grow without a conscious budget edit.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const budgetPath = join(root, "scripts", "engineering-gates.json");
const budget = JSON.parse(readFileSync(budgetPath, "utf8"));

const failures = [];

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) yield full;
  }
}

const coreSrc = join(root, "packages", "core", "src");
const files = [...walk(coreSrc)].filter((f) => !f.includes(`${join(coreSrc, "types")}` + sep() + "turndown"));
function sep() { return process.platform === "win32" ? "\\" : "/"; }

// ---------------------------------------------------------------------------
// Gate 1: import layering. Declarative rules: files under `importer` must not
// import anything matching `forbidden` (path substring of the import target).
// Scanning keys on the `from "<path>"` tail so multi-line import statements cannot
// bypass the gate; inline type-position references are type-erased (no runtime edge).
// The dependency direction: provider adapters are session-free; config is
// session/agent-free; types stay leafward.
// ---------------------------------------------------------------------------
const IMPORT_RULES = [
  {
    name: "providers are session/agent-free (WS6)",
    importer: /^packages\/core\/src\/providers\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//],
  },
  {
    name: "config is session/agent-free (WS7)",
    importer: /^packages\/core\/src\/config\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//],
  },
  {
    name: "types are leafward (WS7)",
    importer: /^packages\/core\/src\/types\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//, /(["'])\.\.\/tools\//, /(["'])\.\.\/sandbox\//],
  },
  {
    name: "compaction is session-free (WS7 binder direction)",
    importer: /^packages\/core\/src\/compaction\//,
    forbidden: [/(["'])\.\.\/session\/session\.js/, /(["'])\.\.\/agent\/agent-run\//],
  },
  {
    name: "tools do not import session orchestration",
    importer: /^packages\/core\/src\/tools\//,
    forbidden: [/(["'])\.\.\/session\/session\.js/, /(["'])\.\.\/agent\/agent-run\//],
  },
  {
    name: "permissions are session-free",
    importer: /^packages\/core\/src\/permissions\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//],
  },
  {
    name: "sandbox is session/agent-free outside its session binder",
    importer: /^packages\/core\/src\/sandbox\//,
    exclude: /\/sessionBind\.ts$/,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//],
  },
];

for (const file of files) {
  const rel = relative(root, file).split(sep()).join("/");
  const src = readFileSync(file, "utf8");
  for (const rule of IMPORT_RULES) {
    if (!rule.importer.test(rel)) continue;
    if (rule.exclude?.test(rel)) continue;
    for (const pat of rule.forbidden) {
      const lines = src.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (/\bfrom\s+["']/.test(lines[i]) && pat.test(lines[i])) {
          failures.push(
            `[import-gate:${rule.name}] ${rel}:${i + 1}\n  ${lines[i].trim()}`,
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Gate 1b: leaf-direction ratchet. The capability-leaf order is
// paths < types < config < providers < sandbox < permissions: a leaf may depend only on
// leaves below it, never upward and never on session/agent/tools/workspace/etc.
// The exact current violations are frozen in leaf-edge-baseline.json; the set
// may only shrink. Any NEW upward edge fails the build — this is the executable
// form of the package-split decision: folder layering is enforced here, and a
// physical extraction becomes possible exactly when a leaf's baseline empties.
{
  const baseline = JSON.parse(readFileSync(join(root, "scripts/leaf-edge-baseline.json"), "utf8"));
  const ORDER = { paths: 0, types: 1, config: 2, providers: 3, sandbox: 4, permissions: 5 };
  const current = new Map(); // "src->tgt" -> Set("file :: target")
  for (const file of files) {
    const rel = relative(root, file).split(sep()).join("/");
    const m = rel.match(/^packages\/core\/src\/([^/]+)\//);
    if (!m) continue;
    const srcFolder = m[1];
    if (!(srcFolder in ORDER)) continue;
    if (rel.includes("sessionBind")) continue; // sanctioned binder seam
    const relInSrc = rel.replace(/^packages\/core\/src\//, "");
    const src = readFileSync(file, "utf8");
    for (const line of src.split("\n")) {
      const im = line.match(/\bfrom\s+["'](\.{1,2}\/[^"']+)["']/);
      if (!im) continue;
      const tgtRel = im[1].replace(/^\.\//, "").replace(/^\.\.\//, "");
      // The root `types.ts` barrel documents itself as the public surface of
      // the types/ domain — importing it IS importing the types leaf, not an
      // escape above the leaf order.
      const tgtFolder = tgtRel === "types.js" ? "types" : tgtRel.split("/")[0];
      let key = null;
      if (tgtFolder in ORDER && ORDER[tgtFolder] > ORDER[srcFolder]) {
        key = `${srcFolder}->${tgtFolder}`;
      } else if (!(tgtFolder in ORDER) && im[1].startsWith("../") && !tgtRel.startsWith("..")) {
        key = `${srcFolder}->(above)`;
      }
      if (key) {
        if (!current.has(key)) current.set(key, new Set());
        current.get(key).add(`${relInSrc} :: ${im[1]}`);
      }
    }
  }
  for (const [key, edges] of current) {
    const allowed = new Set(baseline[key] ?? []);
    for (const e of edges) {
      if (!allowed.has(e)) {
        failures.push(
          `[leaf-ratchet] new upward dependency not in baseline: ${key}: ${e}\n` +
          `  Leaf order: paths < types < config < providers < sandbox < permissions. ` +
          `Move the shared code down or invert the dependency; the baseline only shrinks.`,
        );
      }
    }
    // shrinking is good and silent; a baseline entry that no longer exists is
    // simply dead weight the next cleanup may delete.
  }
}

// Gate 2: file-size budgets. Any core source file over `defaults.coreMaxLines`
// needs a budget entry { ceiling, owner, reason }; the entry's ceiling is a
// RATCHET — growth past it fails. Entries without justification fail too.
// ---------------------------------------------------------------------------
const maxDefault = budget.defaults.coreMaxLines;
const entries = budget.files;

for (const file of files) {
  const rel = relative(root, file).split(sep()).join("/");
  const lines = readFileSync(file, "utf8").split("\n").length;
  const entry = entries[rel];
  if (!entry) {
    if (lines > maxDefault) {
      failures.push(
        `[size-gate] ${rel}: ${lines} lines exceeds the ${maxDefault}-line default ` +
          `with no budget entry. Split it (preferred — see WS7 decomposition) or add ` +
          `a justified entry to scripts/engineering-gates.json.`,
      );
    }
    continue;
  }
  if (!entry.owner || !entry.reason) {
    failures.push(`[size-gate] ${rel}: budget entry lacks owner/reason`);
    continue;
  }
  if (lines > entry.ceiling) {
    failures.push(
      `[size-gate] ${rel}: ${lines} lines exceeds its ratchet ceiling ${entry.ceiling} ` +
        `(owner: ${entry.owner}). Size budgets only move DOWN — shrink the file or ` +
        `lower the ceiling in the same change.`,
    );
  }
}


// ---------------------------------------------------------------------------
// Gate 3: living-doc path freshness. Prose in user/developer docs cites
// repo-relative source paths; reorganization moves files and the citations
// silently rot. Fenced code blocks are illustrative samples, not citations,
// and dated engineering logs are point-in-time history — both excluded.
// ---------------------------------------------------------------------------
// Date-stamped review/plan documents are point-in-time snapshots: their
// citations (many into reference repos, often on continuation lines where no
// line-level tag applies) are historical evidence, not living references.
const HISTORICAL_DOCS = new Set([
  "ENGINEERING-EVOLUTION-PLAN-2026-12.md",
  "IMPROVEMENTS.md",
  "REVIEW-COMPETITIVE-2026-12-05.md",
  "PLAN-2026-12.md",
]);
const LIVING_DOCS = [
  join(root, "AGENTS.md"),
  join(root, "README.md"),
  ...readdirSync(join(root, "docs"))
    .filter((f) => f.endsWith(".md") && !HISTORICAL_DOCS.has(f))
    .map((f) => join(root, "docs", f)),
].filter((f) => existsSync(f));
const EXTERNAL_REPO_TAG = /(?:^|[\s（(])(?:pi|oc|opencode|dsh|codex|claude-code|cursor)[\s：:]/;

// Longest extension first so `tsx` never truncates to `ts` + stray x.
const DOC_REF = /\b(?:packages|apps|scripts)\/[A-Za-z0-9._/-]+\.(?:tsx|mts|ts|mjs|json|md)(?::\d+(?:-\d+)?)?/g;

let docRefsChecked = 0;
for (const doc of LIVING_DOCS) {
  const rel = relative(root, doc);
  let inFence = false;
  readFileSync(doc, "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return;
      }
      if (inFence) return;
      // Comparative-review docs cite reference-repo paths (`pi packages/...`,
      // `oc \`packages/...\``, `dsh：...\`packages/...\``) that exist in those
      // repos, not this one — existsSync against this root can only produce
      // false positives for them. A line carrying an external repo tag has its
      // citations exempted; lines without a tag keep full validation power.
      if (EXTERNAL_REPO_TAG.test(line)) return;
      for (const m of line.matchAll(DOC_REF)) {
        docRefsChecked++;
        const p = m[0].replace(/:\d+(?:-\d+)?$/, "");
        if (!existsSync(join(root, p))) {
          failures.push(
            `[doc-freshness] ${rel}:${i + 1} cites ${p} — target does not exist. ` +
              `Update the citation or, if the concept is gone, the prose around it.`,
          );
        }
      }
    });
}

// ---------------------------------------------------------------------------
// Gate: supply-chain lifecycle whitelist. Dependencies must not carry
// install-time scripts outside scripts/lifecycle-whitelist.json. Delegated
// to its own script so CI can also run it standalone right after install.
// ---------------------------------------------------------------------------
if (existsSync(join(root, "node_modules", ".pnpm"))) {
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-lifecycle-scripts.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`lifecycle-script whitelist violated:\n${String(err.stderr ?? err.message)}`);
  }
}

if (failures.length > 0) {
  console.error(`engineering gates: ${failures.length} violation(s)\n`);
  for (const f of failures) console.error(f + "\n");
  process.exit(1);
}
console.log(`engineering gates: clean (${files.length} core files, ${docRefsChecked} doc refs checked)`);
