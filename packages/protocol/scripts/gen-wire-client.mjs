#!/usr/bin/env node
/**
 * Generate `src/generated/wireClient.ts`: one typed method per RPC registered
 * in `src/server.ts`. The server registrations are the single source of truth
 * for the method→(params, result) mapping; every hand-written inline type at a
 * client call site is drift the compiler cannot see. Methods whose generics
 * are inline object literals instead of named types are reported as untyped —
 * they cannot appear in a typed client until they are schema-first named.
 *
 * `--check` verifies the committed artifact is current (CI drift gate).
 * The runtime/JSON-schema side lives in the Zod registries; `check:schema`
 * additionally runs check-wire-coverage.mjs to prove request/response/event
 * schema coverage for every registration and the generated method surface.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = join(pkgRoot, "src", "server.ts");
const outPath = join(pkgRoot, "src", "generated", "wireClient.ts");
const checkOnly = process.argv.includes("--check");

const src = readFileSync(serverPath, "utf8");

// Handler name → module it is imported from in server.ts. Type-only imports of
// handlers into the generated leaf are acyclic (nothing imports the generated
// client back) and make `Awaited<ReturnType<typeof handleX>>` resolvable
// without duplicating a single field — the derivation can never drift.
// Every named import in server.ts — both relative modules and packages the
// protocol package already depends on. The generated leaf may re-import any of
// them type-only: package specifiers resolve identically for clients, and
// relative modules are remapped one directory up.
// Registrations post-split live in server/*Methods.ts modules; scan them all.
// Each file's relative imports resolve against its own directory, so the
// type-only re-imports emitted into the generated leaf are remapped per
// source file at parse time (never at emission).
import { readdirSync } from "node:fs";

const serverDir = join(pkgRoot, "src", "server");
const methodModuleFiles = readdirSync(serverDir)
  .filter((f) => /Methods\.ts$/.test(f))
  .sort();
const sources = [
  { text: src, base: "root" },
  ...methodModuleFiles.map((f) => ({
    text: readFileSync(join(serverDir, f), "utf8"),
    base: "server",
  })),
];

/** Relative import path as it must appear in the generated leaf
 * (src/generated/), given the importing file's location. */
function remapModule(mod, base) {
  if (!mod.startsWith("./")) return mod;
  if (base === "root") {
    return mod.replace(/^\.\/server\//, "../server/").replace(/^\.\//, "../");
  }
  return mod.replace(/^\.\//, "../server/");
}

const serverImports = new Map();
for (const source of sources) {
  for (const m of source.text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/gs)) {
    const mod = m[2];
    if (!mod.startsWith("./") && mod !== "@codepilot/core") continue;
    for (const part of m[1].split(",")) {
      const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()?.trim();
      if (name) serverImports.set(name, remapModule(mod, source.base));
    }
  }
}

/** Scan typed registrations in one source text, balancing angle brackets so
 * nested generics inside inline types do not split early. Two shapes:
 *   registerMethod<P, R>(peer, "method", ...)   — server/*Methods.ts modules
 *   peer.onRequest<P, R>("method", ...)          — legacy inline in server.ts
 */
function scanRegistrationsIn(text) {
  const out = [];
  for (const marker of ["registerMethod<", "peer.onRequest<"]) {
    let idx = 0;
    while ((idx = text.indexOf(marker, idx)) !== -1) {
      let i = idx + marker.length;
      let depth = 1;
      let generics = "";
      while (i < text.length && depth > 0) {
        const ch = text[i];
        if (ch === "<") depth++;
        else if (ch === ">") depth--;
        if (depth > 0) generics += ch;
        i++;
      }
      // After the closing `>` expect `(peer,` (registerMethod) or nothing but
      // the method string (onRequest), then `"method"` possibly across space.
      const rest = text.slice(i, i + 200);
      const m = rest.match(/^\s*\(\s*(?:peer\s*,)?\s*"([^"]+)"/);
      if (!m) { idx = i; continue; }
      // Split the two type parameters at the top-level comma.
      let d = 1;
      let comma = -1;
      for (let j = 0; j < generics.length; j++) {
        const ch = generics[j];
        if (ch === "<" || ch === "{" || ch === "(" || ch === "[") d++;
        else if (ch === ">" || ch === "}" || ch === ")" || ch === "]") d--;
        else if (ch === "," && d === 1) { comma = j; break; }
      }
      const norm = (t) => t.replace(/\s+/g, " ").replace(/\s*([<>{},()])\s*/g, "$1").trim();
      const params = norm(comma === -1 ? generics : generics.slice(0, comma));
      const result = norm(comma === -1 ? "void" : generics.slice(comma + 1));
      out.push({ method: m[1], params, result });
      idx = i;
    }
  }
  return out;
}

const requests = sources.flatMap((source) => scanRegistrationsIn(source.text));
const seen = new Set();
const methods = [];
for (const r of requests) {
  if (seen.has(r.method)) continue;
  seen.add(r.method);
  methods.push(r);
}
methods.sort((a, b) => a.method.localeCompare(b.method));

const NAMED = /^[A-Za-z][A-Za-z0-9_]*$/;
/** Identifiers referenced inside a type expression (capitalized ones name
 * types). Inline literals are verbatim-copyable into the client when every
 * type they reference is itself exported from wireTypes — copying the same
 * expression the server registered cannot drift, because regeneration fails
 * the CI check the moment the server side changes. Types derived from server
 * handler internals (`typeof handleX`) are invisible to clients. */
function referencedTypeNames(expr) {
  // String literals inside inline types (`filename?: "AGENTS.md"`) are values,
  // not type references — strip them before scanning for capitalized names.
  const stripped = expr.replace(/"[^"]*"|'[^']*'/g, '""');
  const names = new Set();
  for (const m of stripped.matchAll(/\b[A-Z][A-Za-z0-9_]*\b/g)) names.add(m[0]);
  return [...names];
}
/** A type expression is emittable verbatim when every capitalized type it
 * references is exportable from wireTypes and every `typeof X` value reference
 * resolves through server.ts's own relative imports (emitted as type-only
 * imports into the generated leaf — acyclic, and the derivation can never
 * drift because it is the same expression the server registered). */
function emittableImports(expr, exportableNames) {
  if (expr.length > 600) return null;
  const needed = new Set();
  for (const m of expr.matchAll(/\btypeof\s+([A-Za-z][A-Za-z0-9_]*)/g)) {
    if (!serverImports.has(m[1])) return null;
    needed.add(m[1]);
  }
  if (!referencedTypeNames(expr).every((n) => exportableNames.has(n))) return null;
  return needed;
}

// wireTypes re-exports the schema type names; anything else capitalized in an
// inline literal is either a global utility type or server-internal.
const BUILTIN_TYPE_NAMES = new Set([
  "Array", "Record", "Promise", "Partial", "Readonly", "Exclude", "Extract",
  "Pick", "Omit", "ReturnType", "Awaited", "NonNullable", "Required", "Set", "Map", "unknown", "void", "string", "number", "boolean", "null", "undefined", "true", "false",
]);
const exportableNames = new Set(
  typeNamesOrEmpty().concat([...BUILTIN_TYPE_NAMES]),
);
function typeNamesOrEmpty() {
  // Names importable from wireTypes: every named params/result type seen in
  // registrations, plus schema-registry type names the registrations reuse
  // inside inline literals (they are re-exported by wireTypes as well).
  const names = new Set();
  for (const m of methods) {
    if (NAMED.test(m.params)) names.add(m.params);
    if (NAMED.test(m.result)) names.add(m.result);
    for (const n of referencedTypeNames(m.params)) names.add(n);
    for (const n of referencedTypeNames(m.result)) names.add(n);
  }
  return [...names];
}

const typed = [];
const untyped = [];
const usable = (t) => NAMED.test(t) && exportableNames.has(t);
const valueImports = new Map(); // method -> Set of value names needed for typeof
for (const m of methods) {
  const paramsImports = usable(m.params) ? new Set() : emittableImports(m.params, exportableNames);
  const resultImports = usable(m.result) ? new Set() : emittableImports(m.result, exportableNames);
  if (paramsImports !== null && resultImports !== null) {
    typed.push(m);
    const merged = new Set([...paramsImports, ...resultImports]);
    if (merged.size) valueImports.set(m.method, merged);
  } else {
    untyped.push(m);
  }
}

function methodField(method) {
  // "session/eventsSince" → sessionEventsSince; hyphens camelize too:
  // "mcp/toggle-live" → mcpToggleLive.
  return method
    .replace(/[\/-]([a-zA-Z])/g, (_, c) => c.toUpperCase())
    .replace(/[^A-Za-z0-9_]/g, "");
}

const sortNames = (names) => [...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
const typeNames = sortNames(new Set(
  typed.flatMap((m) => [m.params, m.result])
    .flatMap((t) => (NAMED.test(t) ? [t] : referencedTypeNames(t)))
    .filter((n) => NAMED.test(n) && exportableNames.has(n) && !BUILTIN_TYPE_NAMES.has(n) && !/^handle[A-Z]/.test(n)),
));

// value bindings needed for `typeof` references, grouped by module
const valueImportsByModule = new Map();
for (const names of valueImports.values()) {
  for (const name of names) {
    const mod = serverImports.get(name);
    if (!valueImportsByModule.has(mod)) valueImportsByModule.set(mod, new Set());
    valueImportsByModule.get(mod).add(name);
  }
}

const lines = [];
lines.push("/**");
lines.push(" * GENERATED by scripts/gen-wire-client.mjs — do not edit.");
lines.push(" * Typed facade over the wire peer: one method per server registration.");
lines.push(" * Regenerate with `pnpm --filter @codepilot/protocol gen:client`.");
lines.push(" */");
lines.push("");
const importBlocks = [
  {
    mod: "../server/wireTypes.js",
    text: ["import type {", ...typeNames.map((t) => `  ${t},`), '} from "../server/wireTypes.js";'].join("\n"),
  },
  ...[...valueImportsByModule.entries()].map(([mod, names]) => ({
    mod,
    text: `import type { ${sortNames(names).join(", ")} } from "${mod}";`,
  })),
];
const moduleRank = (mod) => (mod.startsWith(".") ? 1 : 0);
importBlocks.sort((a, b) => moduleRank(a.mod) - moduleRank(b.mod) || a.mod.localeCompare(b.mod));
for (const block of importBlocks) lines.push(block.text);
lines.push("");
lines.push("/** Minimal peer shape the facade needs — the real JSON-RPC peer satisfies it. */");
lines.push("export interface WireRequestPeer {");
lines.push("  request<TParams, TResult>(method: string, params: TParams): Promise<TResult>;");
lines.push("}");
lines.push("");
lines.push("/** Typed client for every schema-named RPC the server registers. Method");
lines.push(" * names are the wire path camelized (`session/eventsSince` → `sessionEventsSince`). */");
lines.push("export class WireClient {");
lines.push("  constructor(private readonly peer: WireRequestPeer) {}");
lines.push("");
const inline = (t) => (NAMED.test(t) ? t : t.replace(/;/g, "; ").replace(/\s*([{}|:&?])\s*/g, "$1").replace(/,\s*/g, ", ").trim());
for (const m of typed) {
  lines.push(`  ${methodField(m.method)}(params: ${inline(m.params)}): Promise<${inline(m.result)}> {`);
  lines.push(`    return this.peer.request("${m.method}", params);`);
  lines.push(`  }`);
  lines.push("");
}
lines.push("}");
lines.push("");
lines.push(`/** Server-registered RPCs without named schema types — invisible to the`);
lines.push(` * typed client until their generics become schema-first named types. */`);
lines.push(`export const UNTYPED_METHODS: readonly string[] = ${JSON.stringify(untyped.map((u) => u.method).sort(), null, 2)};`);
lines.push("");

function formatGenerated(text, filePath) {
  const root = join(pkgRoot, "..", "..");
  const biomeBin = join(root, "node_modules", ".bin", process.platform === "win32" ? "biome.cmd" : "biome");
  if (!existsSync(biomeBin)) return text;
  let current = text;
  for (let pass = 0; pass < 3; pass++) {
    const res = spawnSync(biomeBin, ["format", "--config-path", join(root, "biome.json"), "--stdin-file-path", filePath], {
      input: current,
      encoding: "utf8",
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
      shell: process.platform === "win32",
    });
    if (res.status !== 0 || typeof res.stdout !== "string" || res.stdout.length === 0) {
      process.stderr.write(`biome format failed for ${filePath}: ${res.stderr ?? res.error ?? "unknown error"}\n`);
      process.exit(1);
    }
    if (res.stdout === current) return current;
    current = res.stdout;
  }
  return current;
}

const rendered = formatGenerated(lines.join("\n"), outPath);


if (checkOnly) {
  if (!existsSync(outPath)) {
    process.stderr.write(`Missing generated client: ${outPath}. Run pnpm --filter @codepilot/protocol gen:client.\n`);
    process.exit(1);
  }
  if (readFileSync(outPath, "utf8") !== rendered) {
    process.stderr.write(`Generated client is out of date: ${outPath}. Run pnpm --filter @codepilot/protocol gen:client.\n`);
    process.exit(1);
  }
  process.exit(0);
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, rendered);
process.stdout.write(`wireClient: ${typed.length} typed methods, ${untyped.length} untyped (see UNTYPED_METHODS)\n`);
