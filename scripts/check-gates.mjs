#!/usr/bin/env node
// Engineering quality gates: dependency/import layering and file-size budgets.
// Runs in CI next to biome; fails nonzero with actionable output.
//
// Gates are declarative, every escape hatch is an explicit budget entry with
// owner + reason, and size budgets ratchet — the ceiling records today's size
// so files can shrink but never grow without a conscious budget edit.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
    else if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".d.ts")) yield full;
  }
}

const coreSrc = join(root, "packages", "core", "src");
const files = [...walk(coreSrc)].filter((f) => !f.includes(`${join(coreSrc, "types")}` + sep() + "turndown"));
// C6 gate expansion: the size budget reaches beyond core. Layering gates stay
// core-scoped (their rules name core folders), but file-size discipline is
// universal — protocol/sdk full coverage, apps volume-gated from expansion
// day one so the ratchet starts shrinking instead of licensing growth.
const packageSrcRoots = readdirSync(join(root, "packages"), { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name !== "core")
  .map((d) => join(root, "packages", d.name, "src"));
const appSrcRoots = ["tui", "web"].map((d) => join(root, "apps", d, "src"));
const sizeGateExtraRoots = [...packageSrcRoots, ...appSrcRoots].filter((d) => existsSync(d));
const sizeGateFiles = [...files, ...sizeGateExtraRoots.flatMap((d) => [...walk(d)])];
function sep() { return process.platform === "win32" ? "\\" : "/"; }

// ---------------------------------------------------------------------------
// Gate 1: import layering. Declarative rules: files under `importer` must not
// import anything matching `forbidden` (path substring of the import target).
// Scanning keys on the `from "<path>"` tail so multi-line import statements cannot
// bypass the gate; inline type-position references are type-erased (no runtime edge).
// The dependency direction: config/tools/agent/subagent/mcp/skills stay
// free of session orchestration. Leaf-package direction (providers, sandbox,
// permissions, ...) is enforced at package.json level by check-package-direction.mjs.
// ---------------------------------------------------------------------------
const IMPORT_RULES = [
  {
    name: "config is session/agent-free (WS7)",
    importer: /^packages\/core\/src\/config\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//],
  },
  {
    name: "tools do not import session orchestration",
    importer: /^packages\/core\/src\/tools\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//],
  },
  {
    name: "agent runtime is session-free",
    importer: /^packages\/core\/src\/agent\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/tools\//],
  },
  {
    name: "subagents do not import session orchestration",
    importer: /^packages\/core\/src\/subagent\//,
    forbidden: [/(["'])\.\.\/session\//],
  },
  {
    name: "mcp is orchestration-free",
    importer: /^packages\/core\/src\/mcp\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//, /(["'])\.\.\/tools\//],
  },
  {
    name: "skills are orchestration-free",
    importer: /^packages\/core\/src\/skills\//,
    forbidden: [/(["'])\.\.\/session\//, /(["'])\.\.\/agent\//, /(["'])\.\.\/tools\//],
  },
];

function scanImportLayering(scanFiles, scanRoot) {
  const hits = [];
  for (const file of scanFiles) {
    const rel = relative(scanRoot, file).split(sep()).join("/");
    const src = readFileSync(file, "utf8");
    for (const rule of IMPORT_RULES) {
      if (!rule.importer.test(rel)) continue;
      if (rule.exclude?.test(rel)) continue;
      const lines = src.split("\n");
      for (const pat of rule.forbidden) {
        for (let i = 0; i < lines.length; i++) {
          if (/\bfrom\s+["']/.test(lines[i]) && pat.test(lines[i])) {
            hits.push(`[import-gate:${rule.name}] ${rel}:${i + 1}\n  ${lines[i].trim()}`);
          }
        }
      }
    }
  }
  return hits;
}

// Fixture self-test: each rule must fire on a hand-made violation written to a
// throwaway tree, and a clean control file must produce no hit. A rule that
// cannot prove it fires is noise — rules silently went vacuous once already
// when their target folders moved out of core/src.
{
  const fixtureRoot = mkdtempSync(join(tmpdir(), "import-gate-selftest-"));
  try {
    const violating = {
      config: `export { x } from "../session/x.js";\n`,
      tools: `export { x } from "../agent/x.js";\n`,
      agent: `export { x } from "../tools/x.js";\n`,
      subagent: `export { x } from "../session/x.js";\n`,
      mcp: `export { x } from "../tools/x.js";\n`,
      skills: `export { x } from "../session/x.js";\n`,
    };
    const srcRoot = join(fixtureRoot, "packages", "core", "src");
    for (const [folder, content] of Object.entries(violating)) {
      mkdirSync(join(srcRoot, folder), { recursive: true });
      writeFileSync(join(srcRoot, folder, "fixture.ts"), content);
    }
    writeFileSync(join(srcRoot, "config", "clean.ts"), `export const clean = 1;\n`);
    const hits = scanImportLayering([...walk(srcRoot)], fixtureRoot);
    for (const rule of IMPORT_RULES) {
      if (!hits.some((h) => h.startsWith(`[import-gate:${rule.name}]`))) {
        failures.push(`[self-test] import rule "${rule.name}" did not fire on its fixture violation`);
      }
    }
    if (hits.some((h) => h.includes("clean.ts"))) {
      failures.push("[self-test] clean control file produced an import-gate hit");
    }
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

failures.push(...scanImportLayering(files, root));

// ---------------------------------------------------------------------------
// Gate 2: file-size budgets. Any core source file over `defaults.coreMaxLines`
// needs a budget entry { ceiling, owner, reason }; the entry's ceiling is a
// RATCHET — growth past it fails. Entries without justification fail too.
// ---------------------------------------------------------------------------
const maxDefault = budget.defaults.coreMaxLines;
const entries = budget.files;

for (const file of sizeGateFiles) {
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
  // A ceiling without a way out is a licence to keep the file forever: every
  // entry must name its exit, and grandfathered (shrink-only) entries must
  // also name the structure task owning the split and the target concept map.
  if (!entry.exitCondition) {
    failures.push(`[size-gate] ${rel}: budget entry lacks exitCondition — a ceiling without an exit is a licence`);
  }
  if (/grandfathered/.test(entry.reason) && (!entry.splitTask || !entry.target)) {
    failures.push(`[size-gate] ${rel}: grandfathered entry lacks splitTask/target — see plan §5.0 for the assignment table`);
  }
  if (lines > entry.ceiling) {
    failures.push(
      `[size-gate] ${rel}: ${lines} lines exceeds its ratchet ceiling ${entry.ceiling} ` +
        `(owner: ${entry.owner}). Size budgets only move DOWN — shrink the file or ` +
        `lower the ceiling in the same change.`,
    );
  }
}


// Type-escape ratchet: an `as unknown` double-cast silences the type system
// without validating anything — the count may shrink but never grow. Validating
// at the boundary that owns the value (parser, wire, durable read) is the
// replacement; the ceiling records today's debt so each burn-down sticks.
{
  const ceiling = budget.unknownCastCeiling;
  if (typeof ceiling === "number") {
    let count = 0;
    for (const file of sizeGateFiles) {
      if (!relative(root, file).startsWith(join("packages", "core"))) continue;
      const matches = readFileSync(file, "utf8").match(/as unknown/g);
      if (matches) count += matches.length;
    }
    if (count > ceiling) {
      failures.push(
        `[unknown-cast-gate] core/src carries ${count} \`as unknown\` casts, above the ratchet ceiling ${ceiling}. ` +
          `The budget only moves DOWN — validate at the owning boundary instead of double-casting.`,
      );
    }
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
  "REVIEW-2026-12-08-CROSS-VENDOR.md",
  "REVIEW-VS-PEERS-2026-12-08.md",
  "REVIEW-VS-PEERS-INDEPENDENT-2026-12-08.md",
  "REVIEW-VS-PEERS-2026-12-08.partial-recovery.md",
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
      // Comparative-review docs cite reference-repo paths that exist in the
      // referenced repos, not this one — existsSync against this root can only
      // produce false positives for them. A line carrying an external repo tag
      // has its citations exempted; lines without a tag keep full validation.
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

// Folder-level cycle ratchet: any cyclic folder edge outside the frozen
// baseline fails. The script fixture-self-tests on every run so the detector
// can never rot into a no-op unnoticed.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-architecture.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`architecture cycle gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Workspace package direction: physical leaf packages may not grow upward
// dependencies, and the whole workspace package graph stays acyclic.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-package-direction.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`package direction gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Public-surface ratchet: the exported API of @codepilot/core is frozen
// against its baseline; new exports require a conscious baseline edit.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-public-surface.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`public surface gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Architecture-declaration drift: AGENTS.md claims must match disk both ways.
// See scripts/check-arch-drift.mjs for the two directions and rationale.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-arch-drift.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`arch-drift gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Model-catalog consistency: bundled seeds must match catalog authorities.
// Cheap JSON compare — the pre-build tripwire; deep-equality lives in tests.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-model-catalog.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`model-catalog gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Cross-file clone ratchet: normalised-token shingle detection, baseline-pinned.
// See scripts/check-clones.mjs for method and the loose-to-strict tuning plan.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-clones.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`clone gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Unused-export ratchet: dead surface may shrink but never grow.
// See scripts/check-unused-exports.mjs for method and exemption rationale.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-unused-exports.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`unused-export ratchet violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Protocol-internal layering: composition direction, cli top layer, gateway
// island, generated leaf — see scripts/check-protocol-layers.mjs for the rules.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-protocol-layers.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`protocol layering gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

if (failures.length > 0) {
  console.error(`engineering gates: ${failures.length} violation(s)\n`);
  for (const f of failures) console.error(f + "\n");
  process.exit(1);
}
console.log(`engineering gates: clean (${files.length} core files, ${sizeGateFiles.length} size-gated files, ${docRefsChecked} doc refs checked)`);
