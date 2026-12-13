#!/usr/bin/env node
// Folder-level cycle gate for packages/core/src: builds the folder import
// graph from the TypeScript AST (runtime, type-only, re-export and dynamic
// edges), condenses it into strongly connected components, and fails on any
// cyclic folder edge not frozen in scripts/arch-cycle-baseline.json. The
// baseline only shrinks: breaking a cycle is silent, closing a new one is not.
//
// Every run first executes a temp-dir fixture self-test proving the detector
// still catches a hand-made cycle — a gate that cannot prove it fires is noise.

import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative, resolve as pathResolve } from "node:path";
import ts from "typescript";

const root = new URL("..", import.meta.url).pathname;

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) yield full;
  }
}

/** Folder key for a file under srcRoot: the first path segment, or "(root)"
 * for files directly at the src root. */
function folderOf(srcRoot, file) {
  const rel = relative(srcRoot, file).split("\\").join("/");
  return rel.includes("/") ? rel.split("/")[0] : "(root)";
}

/** Lexically resolve a relative module specifier to the folder it targets.
 * Pure path math — `.js` specifiers need no filesystem lookup because only the
 * folder segment matters. Returns null for non-relative or escaping specifiers. */
function targetFolder(srcRoot, importerFile, spec) {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
  const resolved = pathResolve(dirname(importerFile), spec);
  const rel = relative(srcRoot, resolved).split("\\").join("/");
  if (rel.startsWith("..")) return null;
  return rel.includes("/") ? rel.split("/")[0] : "(root)";
}

/** Extract folder edges (runtime + type-only + re-export + dynamic) of one file. */
function edgesOfFile(srcRoot, file) {
  const src = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const from = folderOf(srcRoot, file);
  const edges = [];
  const push = (spec, typeOnly) => {
    const to = targetFolder(srcRoot, file, spec);
    if (to && to !== from) edges.push({ from, to, typeOnly });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, node.importClause?.isTypeOnly === true);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, node.isTypeOnly === true);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      push(node.arguments[0].text, false);
    }
    // Type-position ImportType nodes (`import("../x.js").T`) form the strict
    // window: erased at compile time, so they never close a runtime cycle —
    // but they DO entangle contracts and block physical extraction. They are
    // ratcheted in a separate baseline class (arch-cycle-baseline.json
    // "strictCyclicEdges"), never mixed into the runtime window.
    if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg) && ts.isStringLiteral(arg.literal)) {
        const to = targetFolder(srcRoot, file, arg.literal.text);
        if (to && to !== from) edges.push({ from, to, typeOnly: true, typePosition: true });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return edges;
}

/** Tarjan SCC over the folder graph. Returns { sccs, cyclicEdges }. */
function condense(edges) {
  const nodes = new Set();
  const adj = new Map();
  for (const e of edges) {
    nodes.add(e.from);
    nodes.add(e.to);
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    adj.get(e.from).add(e.to);
  }
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  let counter = 0;
  const sccs = [];
  function strongconnect(v) {
    index.set(v, counter);
    low.set(v, counter);
    counter++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!index.has(w)) {
        strongconnect(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) === index.get(v)) {
      const scc = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1) sccs.push(scc.sort());
    }
  }
  for (const v of nodes) if (!index.has(v)) strongconnect(v);
  const inScc = new Map();
  sccs.forEach((scc, i) => {
    for (const n of scc) inScc.set(n, i);
  });
  const cyclic = new Set();
  for (const e of edges) {
    if (inScc.has(e.from) && inScc.get(e.from) === inScc.get(e.to)) {
      cyclic.add(`${e.from}->${e.to}`);
    }
  }
  return { sccs, cyclicEdges: cyclic };
}

function scan(srcRoot) {
  const edges = [];
  for (const file of walk(srcRoot)) edges.push(...edgesOfFile(srcRoot, file));
  // Legacy window: statement-level imports/exports/dynamic edges only — the
  // semantics the original baseline was frozen under. Strict window: adds
  // type-position ImportType edges (contract entanglement, compile-erased).
  const legacyEdges = edges.filter((e) => !e.typePosition);
  return { ...condense(legacyEdges), strict: condense(edges) };
}

// ---------------------------------------------------------------------------
// Fixture self-test: a hand-made a<->b cycle must be detected; removing one
// edge must clear it. Runs on every invocation so the gate can never rot into
// a no-op unnoticed.
// ---------------------------------------------------------------------------
function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "archgate-"));
  try {
    for (const f of ["a", "b", "c"]) mkdirSync(join(dir, f));
    writeFileSync(join(dir, "a", "x.ts"), 'import "../b/y.js";\nexport const ax = 1;\n');
    writeFileSync(join(dir, "b", "y.ts"), 'import "../a/x.js";\nexport const by = 1;\n');
    writeFileSync(join(dir, "c", "z.ts"), 'export const cz = 1;\n');
    const cyclic = scan(dir);
    if (!cyclic.cyclicEdges.has("a->b") || !cyclic.cyclicEdges.has("b->a")) {
      throw new Error(`self-test fixture cycle not detected: ${[...cyclic.cyclicEdges].join(",")}`);
    }
    writeFileSync(join(dir, "b", "y.ts"), 'export const by = 1;\n');
    const clean = scan(dir);
    if (clean.cyclicEdges.size > 0) {
      throw new Error(`self-test clean fixture still cyclic: ${[...clean.cyclicEdges].join(",")}`);
    }
    // A type-only edge must close a cycle too — physical extraction depends on
    // type independence, so the gate treats kinds uniformly.
    writeFileSync(join(dir, "b", "y.ts"), 'import type { ax } from "../a/x.js";\nexport const by = 1;\n');
    const typed = scan(dir);
    if (!typed.cyclicEdges.has("b->a")) {
      throw new Error("self-test type-only cycle edge not detected");
    }
    // A type-position ImportType edge must NOT enter the legacy window but
    // MUST close the cycle in the strict window.
    writeFileSync(join(dir, "b", "y.ts"), 'export type Ref = import("../a/x.js").ax;\nexport const by = 1;\n');
    const tp = scan(dir);
    if (tp.cyclicEdges.has("b->a")) {
      throw new Error("type-position edge leaked into the legacy window");
    }
    if (!tp.strict.cyclicEdges.has("b->a")) {
      throw new Error("self-test type-position cycle edge not detected in strict window");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

selfTest();

const srcRoot = join(root, "packages", "core", "src");
const baselinePath = join(root, "scripts", "arch-cycle-baseline.json");
const { sccs, cyclicEdges, strict } = scan(srcRoot);
const strictCyclic = strict.cyclicEdges;

// Maintenance mode: regenerate the baseline after deliberately breaking a
// cycle or when first adopting the gate. Never use it to bless a NEW cycle —
// the ratchet is meaningless if regenerated to silence a failure.
if (process.argv.includes("--write-baseline")) {
  const sorted = [...cyclicEdges].sort();
  const strictSorted = [...strictCyclic].sort();
  writeFileSync(
    baselinePath,
    JSON.stringify({ cyclicEdges: sorted, strictCyclicEdges: strictSorted }, null, 2) + "\n",
  );
  console.log(`arch-cycle-baseline.json written: ${sorted.length} cyclic edges, ${strictSorted.length} strict-window cyclic edges`);
  process.exit(0);
}

// strict component measured in the same scan pass as the legacy window.

const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : { cyclicEdges: [], strictCyclicEdges: [] };
const allowed = new Set(baseline.cyclicEdges ?? []);
const strictAllowed = new Set(baseline.strictCyclicEdges ?? []);
const failures = [];
for (const edge of strictCyclic) {
  if (!strictAllowed.has(edge)) {
    failures.push(
      `[arch-cycle-strict] new cyclic folder dependency including type-position edges: ${edge}\n` +
        `  Inline type references (import("../x.js").T) entangle contracts even though they erase at compile time. ` +
        `Hoist the type to a leaf folder or use a statement-level type import pointing at the leaf — the strict baseline only shrinks.`,
    );
  }
}
for (const e of [...strictAllowed].filter((x) => !strictCyclic.has(x))) {
  failures.push(
    `[arch-cycle-strict] strict baseline edge dissolved and must be pruned: ${e}\n` +
      `  Run \`node scripts/check-architecture.mjs --write-baseline\` and commit the pruned baseline.`,
  );
}
for (const edge of cyclicEdges) {
  if (!allowed.has(edge)) {
    failures.push(
      `[arch-cycle] new cyclic folder dependency: ${edge}\n` +
        `  It closes a strongly connected component {${sccs.find((s) => s.includes(edge.split("->")[0]))?.join(", ")}}. ` +
        `Break it by sinking the shared contract or inverting the dependency — the baseline only shrinks.`,
    );
  }
}
const shrunk = [...allowed].filter((e) => !cyclicEdges.has(e));
// Dissolved entries are progress, but an unpruned baseline degrades the
// ratchet into a trash pile: the window must record the world as it is.
// Pruning is a deliberate act — regenerate, review the diff, commit together
// with the change that dissolved the edge.
for (const e of shrunk) {
  failures.push(
    `[arch-cycle] baseline edge dissolved and must be pruned: ${e}\n` +
      `  Run \`node scripts/check-architecture.mjs --write-baseline\` and commit the pruned baseline with the change that dissolved it.`,
  );
}
if (failures.length > 0) {
  for (const f of failures) console.error(f + "\n");
  process.exit(1);
}
console.log(
  `architecture gate: clean (${cyclicEdges.size} cyclic edges in baseline window` +
    `${shrunk.length > 0 ? `, ${shrunk.length} baseline edges dissolved — delete them from arch-cycle-baseline.json` : ""}; ` +
    `${sccs.length} SCC(s): ${sccs.map((s) => `{${s.join(",")}}`).join(" ")})`,
);
console.log(
  `architecture strict window: ${strictCyclic.size} type-position-inclusive cyclic edges ratcheted (shrink-only contract entanglement measure)`,
);
