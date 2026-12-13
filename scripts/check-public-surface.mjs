#!/usr/bin/env node
// Public-surface gate for @codepilot/core: enumerates every export of the
// package entrypoints (`.`, `./reasoning`, `./invocation-ledger`), classifies
// each stable/internal by cross-package consumption inside the monorepo
// (stable := imported by protocol, sdk, or any app — those are the thin
// clients the API exists for), and fails when the surface drifts from
// scripts/public-surface-baseline.json. Adding an export is a conscious act:
// the baseline entry records name, kind, origin and surface label.
//
// Self-tests on a temp fixture on every run, same rationale as the arch gate.

import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative, resolve as pathResolve } from "node:path";
import ts from "typescript";

const root = new URL("..", import.meta.url).pathname;

/** Per-package measurement config. Entry points derive from each package's
 * exports map at runtime — a new subpath in package.json can never slip past
 * the gate unmeasured. Consumers are the downstream packages a surface exists
 * for; the dependency direction (core consumed by everything, protocol never
 * consumed by core) is encoded in the consumer roots. */
const APP_ROOTS = ["apps/tui/src", "apps/web/src", "apps/desktop/src", "apps/vscode/src", "apps/idea/src"];

/** Broad consumer measurement set: consumption inside any package or app
 * marks an export stable. Overinclusive by design — classification is advisory
 * metadata; the ratchet's enforcement is drift detection against the baseline. */
const ALL_DOWNSTREAM = ["packages/agentkernel/src", "packages/context/src", "packages/contracts/src", "packages/core/src", "packages/environment/src", "packages/evals/src", "packages/gitops/src", "packages/hooks/src", "packages/mcp/src", "packages/memory/src", "packages/paths/src", "packages/permissions/src", "packages/plugins/src", "packages/protocol/src", "packages/providers/src", "packages/sandbox/src", "packages/sdk/src", "packages/session-store/src", "packages/skills/src", "packages/subagent/src", "packages/system-prompt/src", "packages/telemetry/src", "packages/toolkernel/src", "packages/tools/src", "packages/trust/src", "packages/ui-kit/src", "packages/workspace/src", ...APP_ROOTS];

const PACKAGES = {
  core: {
    dir: "packages/core",
    specRe: /^@codepilot\/core(\/reasoning|\/invocation-ledger)?$/,
    consumerRoots: ["packages/protocol/src", "packages/sdk/src", ...APP_ROOTS],
  },
  protocol: {
    dir: "packages/protocol",
    specRe: /^@codepilot\/protocol(\/.*)?$/,
    consumerRoots: ["packages/sdk/src", ...APP_ROOTS],
  },
  agentkernel: {
    dir: "packages/agentkernel",
    specRe: /^@codepilot\/agentkernel(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  context: {
    dir: "packages/context",
    specRe: /^@codepilot\/context(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  contracts: {
    dir: "packages/contracts",
    specRe: /^@codepilot\/contracts(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  environment: {
    dir: "packages/environment",
    specRe: /^@codepilot\/environment(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  evals: {
    dir: "packages/evals",
    specRe: /^@codepilot\/evals(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  gitops: {
    dir: "packages/gitops",
    specRe: /^@codepilot\/gitops(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  hooks: {
    dir: "packages/hooks",
    specRe: /^@codepilot\/hooks(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  mcp: {
    dir: "packages/mcp",
    specRe: /^@codepilot\/mcp(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  memory: {
    dir: "packages/memory",
    specRe: /^@codepilot\/memory(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  paths: {
    dir: "packages/paths",
    specRe: /^@codepilot\/paths(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  permissions: {
    dir: "packages/permissions",
    specRe: /^@codepilot\/permissions(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  plugins: {
    dir: "packages/plugins",
    specRe: /^@codepilot\/plugins(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  providers: {
    dir: "packages/providers",
    specRe: /^@codepilot\/providers(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  sandbox: {
    dir: "packages/sandbox",
    specRe: /^@codepilot\/sandbox(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  sdk: {
    dir: "packages/sdk",
    specRe: /^@codepilot\/sdk(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  "session-store": {
    dir: "packages/session-store",
    specRe: /^@codepilot\/session-store(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  skills: {
    dir: "packages/skills",
    specRe: /^@codepilot\/skills(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  subagent: {
    dir: "packages/subagent",
    specRe: /^@codepilot\/subagent(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  "system-prompt": {
    dir: "packages/system-prompt",
    specRe: /^@codepilot\/system-prompt(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  telemetry: {
    dir: "packages/telemetry",
    specRe: /^@codepilot\/telemetry(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  toolkernel: {
    dir: "packages/toolkernel",
    specRe: /^@codepilot\/toolkernel(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  tools: {
    dir: "packages/tools",
    specRe: /^@codepilot\/tools(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  trust: {
    dir: "packages/trust",
    specRe: /^@codepilot\/trust(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  "ui-kit": {
    dir: "packages/ui-kit",
    specRe: /^@codepilot\/ui-kit(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
  workspace: {
    dir: "packages/workspace",
    specRe: /^@codepilot\/workspace(\/.*)?$/,
    consumerRoots: ALL_DOWNSTREAM,
  },
};

/** dist path in an exports entry → source file, e.g. ./dist/generated/x.js → src/generated/x.ts */
function entrypointSource(pkgDir, distPath) {
  const rel = distPath.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts");
  return join(root, pkgDir, rel);
}

function entrypointsOf(pkgDir) {
  const pkgJson = JSON.parse(readFileSync(join(root, pkgDir, "package.json"), "utf8"));
  const out = {};
  for (const [subpath, target] of Object.entries(pkgJson.exports ?? {})) {
    const imp = typeof target === "string" ? target : target.import;
    if (!imp) continue;
    const src = entrypointSource(pkgDir, imp);
    if (existsSync(src)) out[subpath] = src;
  }
  return out;
}

function* walk(dir, exts = [".ts", ".tsx", ".mts"]) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full, exts);
    else if (exts.some((e) => entry.endsWith(e)) && !entry.endsWith(".d.ts")) yield full;
  }
}

function parse(file) {
  return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function resolveLocal(fromFile, spec) {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
  const base = pathResolve(dirname(fromFile), spec.replace(/\.js$/, ".ts"));
  for (const cand of [base, base.replace(/\.ts$/, ".tsx"), join(base.replace(/\.ts$/, ""), "index.ts")]) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return null;
}

/** All export names of an entrypoint: { name -> { kind, origin } }. Recursively
 * expands local `export *` chains with cycle protection. */
function surfaceOf(entryFile) {
  const out = new Map();
  const seen = new Set();
  const visit = (file, depthEntry) => {
    if (seen.has(file)) return;
    seen.add(file);
    const sf = parse(file);
    const note = (name, kind, origin) => {
      if (!out.has(name)) out.set(name, { kind, origin });
    };
    for (const stmt of sf.statements) {
      if (ts.isExportDeclaration(stmt)) {
        const spec = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : null;
        const typeOnly = stmt.isTypeOnly;
        if (!stmt.exportClause && spec) {
          const target = resolveLocal(file, spec);
          if (target) visit(target, false);
          continue;
        }
        if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            note(el.name.text, typeOnly || el.isTypeOnly ? "type" : "value", relative(root, file).split("\\").join("/"));
          }
        }
      } else if (ts.isVariableStatement(stmt) && stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) note(d.name.text, "value", relative(root, file).split("\\").join("/"));
        }
      } else if (
        (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) &&
        stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
        stmt.name
      ) {
        const isType = ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt);
        note(stmt.name.text, isType ? "type" : "value", relative(root, file).split("\\").join("/"));
      }
    }
  };
  visit(entryFile, true);
  return out;
}

/** Names consumed cross-package matching one package's specifier regex. */
function consumption(specRe, rootPaths) {
  const consumed = new Map(); // name -> Set(consumer file)
  const roots = rootPaths.map((p) => join(root, p));
  for (const r of roots) {
    if (!existsSync(r)) continue;
    for (const file of walk(r)) {
      const sf = parse(file);
      const scan = (node) => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          if (specRe.test(node.moduleSpecifier.text) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
            for (const el of node.importClause.namedBindings.elements) {
              const name = (el.propertyName ?? el.name).text;
              if (!consumed.has(name)) consumed.set(name, new Set());
              consumed.get(name).add(relative(root, file).split("\\").join("/"));
            }
          }
          // re-export consumption: export { x } from the measured package
          if (specRe.test(node.moduleSpecifier.text) && ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
            for (const el of node.exportClause.elements) {
              const name = (el.propertyName ?? el.name).text;
              if (!consumed.has(name)) consumed.set(name, new Set());
              consumed.get(name).add(relative(root, file).split("\\").join("/"));
            }
          }
        }
        // dynamic import("spec") with a literal specifier: destructured names in
        // the enclosing statement count as consumption. Promise.all position
        // matching is over-approximated — false stable pins surface harmlessly,
        // false internal would license wrongful pruning, so overcounting is the
        // safe direction.
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) && specRe.test(node.arguments[0].text)) {
          let scope = node.parent;
          while (scope && !ts.isVariableStatement(scope) && !ts.isExpressionStatement(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
          const collect = (n) => {
            if (ts.isBindingElement(n) && ts.isIdentifier(n.name)) {
              const name = (n.propertyName && ts.isIdentifier(n.propertyName) ? n.propertyName : n.name).text;
              if (!consumed.has(name)) consumed.set(name, new Set());
              consumed.get(name).add(relative(root, file).split("\\").join("/"));
            }
            ts.forEachChild(n, collect);
          };
          if (scope && !ts.isSourceFile(scope)) collect(scope);
        }
        ts.forEachChild(node, scan);
      };
      scan(sf);
    }
  }
  return consumed;
}

function computePackageSurface(cfg) {
  const consumed = consumption(cfg.specRe, cfg.consumerRoots);
  const entries = {};
  for (const file of Object.values(entrypointsOf(cfg.dir))) {
    for (const [name, meta] of surfaceOf(file)) {
      if (entries[name]) continue; // earlier entrypoint wins on duplicates
      entries[name] = {
        kind: meta.kind,
        surface: consumed.has(name) ? "stable" : "internal",
        origin: meta.origin,
        consumers: consumed.has(name) ? [...consumed.get(name)].sort() : [],
      };
    }
  }
  return Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
}

function computeSurface() {
  const out = {};
  for (const [pkg, cfg] of Object.entries(PACKAGES)) {
    out[pkg] = computePackageSurface(cfg);
  }
  return out;
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "surfacegate-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "index.ts"),
      'export { foo } from "./impl.js";\nexport type { Bar } from "./impl.js";\nexport const local = 1;\n');
    writeFileSync(join(dir, "src", "impl.ts"), "export const foo = 1;\nexport type Bar = string;\n");
    const surf = surfaceOf(join(dir, "src", "index.ts"));
    if (!surf.has("foo") || !surf.has("Bar") || !surf.has("local")) {
      throw new Error(`fixture surface incomplete: ${[...surf.keys()].join(",")}`);
    }
    if (surf.get("Bar").kind !== "type" || surf.get("foo").kind !== "value") {
      throw new Error("fixture kind detection wrong");
    }
    // export * expansion must be followed
    writeFileSync(join(dir, "src", "index.ts"), 'export * from "./impl.js";\n');
    const star = surfaceOf(join(dir, "src", "index.ts"));
    if (!star.has("foo") || !star.has("Bar")) throw new Error("export * expansion not followed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

selfTest();

const baselinePath = join(root, "scripts", "public-surface-baseline.json");
const current = computeSurface();

if (process.argv.includes("--write-baseline")) {
  writeFileSync(baselinePath, JSON.stringify(current, null, 2) + "\n");
  const counts = Object.entries(current).map(([pkg, e]) => `${pkg}: ${Object.keys(e).length}`).join(", ");
  console.log(`public-surface-baseline.json written (${counts})`);
  process.exit(0);
}

const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
const failures = [];
const stats = [];
for (const [pkg, entries] of Object.entries(current)) {
  const baseEntries = baseline[pkg] ?? {};
  for (const [name, meta] of Object.entries(entries)) {
    const base = baseEntries[name];
    if (!base) {
      failures.push(
        `[public-surface] new export "${name}" in ${pkg} (${meta.kind}, ${meta.origin}) is not in the baseline.\n` +
        `  Adding to the public API is a conscious act: regenerate with --write-baseline in the same change ` +
        `and review the surface label (stable := consumed cross-package, internal otherwise).`,
      );
    } else if (base.kind !== meta.kind) {
      failures.push(`[public-surface] ${pkg} export "${name}" changed kind ${base.kind} -> ${meta.kind} — a breaking API change.`);
    } else if (base.surface !== meta.surface) {
      // internal -> stable happens naturally when a thin client starts consuming;
      // stable -> internal means consumers were dropped — either is a conscious
      // classification event that belongs in the diff.
      failures.push(
        `[public-surface] ${pkg} export "${name}" surface changed ${base.surface} -> ${meta.surface}. ` +
        `Regenerate the baseline in the same change if intentional.`,
      );
    }
  }
  for (const name of Object.keys(baseEntries)) {
    if (!entries[name]) {
      failures.push(`[public-surface] ${pkg} export "${name}" was removed — breaking for any external consumer; regenerate the baseline deliberately.`);
    }
  }
  const stable = Object.values(entries).filter((e) => e.surface === "stable").length;
  stats.push(`${pkg}: ${Object.keys(entries).length} exports, ${stable} stable / ${Object.keys(entries).length - stable} internal`);
}

if (failures.length > 0) {
  for (const f of failures) console.error(f + "\n");
  process.exit(1);
}
console.log(`public surface gate: clean (${stats.join("; ")})`);
