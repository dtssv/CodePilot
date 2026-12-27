#!/usr/bin/env node
// Engineering quality gates: import layering, supply chain, package direction,
// and protocol layering.
// Runs in CI next to biome; fails nonzero with actionable output.
//

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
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
// throwaway tree, and a clean control file must produce no hit — guards
// against vacuous rules.
{
  const fixtureRoot = mkdtempSync(join(tmpdir(), "import-gate-selftest-"));
  try {
    const violating = {
      config: `export { x } from "../session/x.js";\n`,
      tools: `export { x } from "../agent/x.js";\n`,
      agent: `export { x } from "../tools/x.js";\n`,
      subagent: `export { x } from "../session/x.js";\n`,
      mcp: `export { x } from "../tools/x.js";\n`,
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

// Source-plane consistency: workspace tests must not silently mix source and
// stale artifact implementations. The checker carries its own negative fixtures.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-source-plane.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`source-plane gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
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


// Public API: cross-package imports must resolve through declared exports
// subpaths — deep imports into unexported files bypass the owner's surface.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-public-api.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`public-api gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Large-file whitelist: files over the line threshold in package src/ trees
// must be explicitly whitelisted; stale entries fail. Anti-regression signal
// only — not a line-count ratchet.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-file-sizes.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`large-file gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Provider request input ledger: every StreamChatOptions key must be declared
// wire-visible or host-only, with wire-visible keys split into content/control.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-request-input-ledger.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`request-input ledger gate violated:
${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Thin clients must not import engine internals or TUI capability/write APIs.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-client-imports.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`client import gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

// Architecture-declaration freshness: AGENTS.md package/app claims must match
// disk — a gate that exists but never runs is not a gate.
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

// Per-package test ownership: every package with src/ proves its own behavior
// in its own suite, and core's test-file share is a ratchet that only shrinks.
{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-package-tests.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`package test-ownership gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-function-length.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`function-length gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-file-naming.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`file-naming gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "test-shards.mjs"), "--shards", "4", "--verify"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`test-shard balance violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-export-budget.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`export budget violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-no-package-output.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`package output gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-host-width.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`host-width gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-coverage-contract.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`coverage contract gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-version-sync.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`version sync violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

{
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync(process.execPath, [join(root, "scripts", "check-release-packaging.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failures.push(`release packaging gate violated:\n${String(err.stderr ?? err.stdout ?? err.message)}`);
  }
}

if (failures.length > 0) {
  console.error(`engineering gates: ${failures.length} violation(s)\n`);
  for (const f of failures) console.error(f + "\n");
  process.exit(1);
}
console.log(`engineering gates: clean (${files.length} core files)`);
