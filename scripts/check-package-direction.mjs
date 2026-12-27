#!/usr/bin/env node
// Workspace package direction gate. Physical extraction is meaningful only if
// leaf packages cannot grow upward dependencies again; this freezes the DAG at
// package.json level rather than relying on review prose.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Build a Map from entries, failing loudly on duplicate keys instead of
 * silently letting a later row overwrite an earlier one. */
function uniqueMap(label, entries) {
  const out = new Map();
  for (const [key, value] of entries) {
    if (out.has(key)) throw new Error(`${label} has duplicate key ${key}`);
    out.set(key, value);
  }
  return out;
}

// Exact workspace-dependency allowances for the kernel chain. Apps are
// measured for cycles but not constrained to a single shape: a host may
// compose core/protocol/web/ui-kit according to its distribution needs.
const ALLOWED = uniqueMap("ALLOWED", [
  ["@codepilot/contracts", new Set()],
  ["@codepilot/platform", new Set()],
  ["@codepilot/jsonstream", new Set()],
  ["@codepilot/filechange", new Set(["@codepilot/contracts", "@codepilot/platform"])],
  ["@codepilot/session-store", new Set(["@codepilot/contracts", "@codepilot/platform", "@codepilot/telemetry"])],
  ["@codepilot/trust", new Set(["@codepilot/contracts", "@codepilot/platform"])],
  ["@codepilot/sandbox", new Set(["@codepilot/contracts", "@codepilot/platform", "@codepilot/trust"])],
  ["@codepilot/permissions", new Set(["@codepilot/contracts", "@codepilot/platform", "@codepilot/sandbox"])],
  ["@codepilot/providers", new Set(["@codepilot/contracts", "@codepilot/platform", "@codepilot/trust"])],
  ["@codepilot/context", new Set(["@codepilot/contracts", "@codepilot/platform", "@codepilot/providers", "@codepilot/session-store"])],
  ["@codepilot/telemetry", new Set(["@codepilot/contracts", "@codepilot/trust", "@codepilot/platform"])],
  ["@codepilot/hooks", new Set(["@codepilot/contracts", "@codepilot/sandbox"])],
  ["@codepilot/workspace", new Set(["@codepilot/contracts", "@codepilot/platform", "@codepilot/sandbox", "@codepilot/session-store"])],
  ["@codepilot/mcp", new Set(["@codepilot/contracts", "@codepilot/platform", "@codepilot/sandbox", "@codepilot/trust"])],
  ["@codepilot/memory", new Set(["@codepilot/contracts", "@codepilot/platform", "@codepilot/trust"])],
  ["@codepilot/skills", new Set(["@codepilot/contracts", "@codepilot/platform", "@codepilot/providers", "@codepilot/telemetry", "@codepilot/trust"])],
  ["@codepilot/system-prompt", new Set(["@codepilot/context", "@codepilot/contracts", "@codepilot/platform", "@codepilot/memory", "@codepilot/skills"])],
  // Kernel is the merged tool/agent kernel primitive layer: it may compose all
  // lower-tier packages (mcp/platform/sandbox included), never core or apps.
  ["@codepilot/kernel", new Set([
    "@codepilot/contracts",
    "@codepilot/hooks",
    "@codepilot/mcp",
    "@codepilot/platform",
    "@codepilot/permissions",
    "@codepilot/providers",
    "@codepilot/sandbox",
    "@codepilot/telemetry",
    "@codepilot/workspace",
  ])],
  ["@codepilot/agentloop", new Set(["@codepilot/kernel", "@codepilot/context", "@codepilot/jsonstream", "@codepilot/contracts", "@codepilot/hooks", "@codepilot/permissions", "@codepilot/providers", "@codepilot/telemetry"])],
  ["@codepilot/plugins", new Set(["@codepilot/kernel", "@codepilot/contracts", "@codepilot/hooks", "@codepilot/mcp", "@codepilot/session-store", "@codepilot/trust", "@codepilot/sandbox", "@codepilot/platform"])],
  ["@codepilot/subagent", new Set(["@codepilot/agentloop", "@codepilot/context", "@codepilot/contracts", "@codepilot/platform", "@codepilot/hooks", "@codepilot/memory", "@codepilot/permissions", "@codepilot/providers", "@codepilot/sandbox", "@codepilot/session-store", "@codepilot/skills", "@codepilot/telemetry", "@codepilot/kernel", "@codepilot/tools", "@codepilot/trust", "@codepilot/workspace"])],
  ["@codepilot/tools", new Set(["@codepilot/kernel", "@codepilot/contracts", "@codepilot/mcp", "@codepilot/memory", "@codepilot/platform", "@codepilot/permissions", "@codepilot/providers", "@codepilot/sandbox", "@codepilot/session-store", "@codepilot/skills", "@codepilot/trust", "@codepilot/workspace"])],
  ["@codepilot/config", new Set(["@codepilot/browser", "@codepilot/contracts", "@codepilot/hooks", "@codepilot/mcp", "@codepilot/permissions", "@codepilot/platform", "@codepilot/providers", "@codepilot/sandbox", "@codepilot/subagent", "@codepilot/tools", "@codepilot/trust"])],
  ["@codepilot/session", new Set(["@codepilot/agentloop", "@codepilot/browser", "@codepilot/config", "@codepilot/context", "@codepilot/contracts", "@codepilot/hooks", "@codepilot/kernel", "@codepilot/mcp", "@codepilot/memory", "@codepilot/permissions", "@codepilot/platform", "@codepilot/plugins", "@codepilot/providers", "@codepilot/sandbox", "@codepilot/session-store", "@codepilot/skills", "@codepilot/subagent", "@codepilot/system-prompt", "@codepilot/telemetry", "@codepilot/tools", "@codepilot/trust", "@codepilot/workspace"])],
  ["@codepilot/core", new Set(["@codepilot/contracts", "@codepilot/platform", "@codepilot/session-store", "@codepilot/trust", "@codepilot/sandbox", "@codepilot/permissions", "@codepilot/providers", "@codepilot/context", "@codepilot/telemetry", "@codepilot/hooks", "@codepilot/workspace", "@codepilot/mcp", "@codepilot/memory", "@codepilot/skills", "@codepilot/system-prompt", "@codepilot/kernel", "@codepilot/agentloop", "@codepilot/tools", "@codepilot/subagent", "@codepilot/plugins", "@codepilot/browser", "@codepilot/config", "@codepilot/session"])],
  ["@codepilot/protocol", new Set(["@codepilot/contracts", "@codepilot/core", "@codepilot/filechange", "@codepilot/providers", "@codepilot/telemetry", "@codepilot/sandbox"])],
  ["@codepilot/sdk", new Set(["@codepilot/contracts", "@codepilot/core", "@codepilot/protocol", "@codepilot/sandbox"])],
  ["@codepilot/evals", new Set(["@codepilot/agentloop", "@codepilot/browser", "@codepilot/context", "@codepilot/core", "@codepilot/kernel", "@codepilot/memory", "@codepilot/sandbox", "@codepilot/session", "@codepilot/skills", "@codepilot/system-prompt"])],
  ["@codepilot/ui-kit", new Set(["@codepilot/contracts", "@codepilot/filechange", "@codepilot/jsonstream"])],
  // Controlled-browser leaf: tool shells need the kernel contract, snapshot
  // sanitization reuses the MCP untrusted-text pipe, config types live in
  // contracts. No upward edges — session/core compose it.
  ["@codepilot/browser", new Set(["@codepilot/contracts", "@codepilot/kernel", "@codepilot/mcp", "@codepilot/workspace"])],
]);

// Category layer order from the package-structure plan. The exact ALLOWED map
// remains the precise edge budget; categories are the coarser anti-inversion
// rule that a future whitelist edit cannot accidentally erase. Lower numbers
// are lower layers. Equal-category edges are legal only from a later rank to
// an earlier rank, so intra-category order stays a DAG instead of degenerating
// into a mutually recursive blob.
const CATEGORY = uniqueMap("CATEGORY", [
  ["@codepilot/contracts", { tier: 1, rank: 0 }],
  ["@codepilot/platform", { tier: 1, rank: 1 }],
  ["@codepilot/jsonstream", { tier: 1, rank: 4 }],
  ["@codepilot/filechange", { tier: 1, rank: 5 }],

  ["@codepilot/trust", { tier: 2, rank: 0 }],
  ["@codepilot/telemetry", { tier: 2, rank: 1 }],
  ["@codepilot/sandbox", { tier: 2, rank: 2 }],
  ["@codepilot/permissions", { tier: 2, rank: 3 }],
  ["@codepilot/hooks", { tier: 2, rank: 4 }],

  ["@codepilot/session-store", { tier: 3, rank: 0 }],
  ["@codepilot/memory", { tier: 3, rank: 1 }],
  ["@codepilot/mcp", { tier: 3, rank: 2 }],
  ["@codepilot/providers", { tier: 3, rank: 3 }],
  ["@codepilot/skills", { tier: 3, rank: 4 }],
  ["@codepilot/ui-kit", { tier: 3, rank: 5 }],
  ["@codepilot/workspace", { tier: 3, rank: 6 }],

  ["@codepilot/context", { tier: 4, rank: 0 }],
  ["@codepilot/kernel", { tier: 4, rank: 1 }],
  ["@codepilot/agentloop", { tier: 4, rank: 3 }],

  ["@codepilot/tools", { tier: 5, rank: 0 }],
  ["@codepilot/subagent", { tier: 5, rank: 1 }],
  ["@codepilot/plugins", { tier: 5, rank: 2 }],
  ["@codepilot/system-prompt", { tier: 5, rank: 3 }],
  ["@codepilot/browser", { tier: 5, rank: 4 }],
  ["@codepilot/config", { tier: 5, rank: 5 }],
  ["@codepilot/session", { tier: 5, rank: 6 }],

  ["@codepilot/core", { tier: 6, rank: 0 }],
  ["@codepilot/protocol", { tier: 6, rank: 1 }],
  ["@codepilot/evals", { tier: 6, rank: 1 }],
  ["@codepilot/sdk", { tier: 6, rank: 2 }],

  // Apps compose the library layers above; ordering captures desktop -> web.
  ["@codepilot/web", { tier: 7, rank: 0 }],
  ["@codepilot/tui", { tier: 7, rank: 1 }],
  ["@codepilot/desktop", { tier: 7, rank: 2 }],
  ["codepilot-vscode", { tier: 7, rank: 3 }],
]);

const APP_PACKAGES = new Set(["@codepilot/web", "@codepilot/tui", "@codepilot/desktop", "codepilot-vscode"]);

function descriptorFailure(name, descriptor) {
  if (
    typeof descriptor !== "object" ||
    descriptor === null ||
    typeof descriptor.tier !== "number" ||
    typeof descriptor.rank !== "number" ||
    !Number.isFinite(descriptor.tier) ||
    !Number.isFinite(descriptor.rank)
  ) {
    return `${name} has an invalid category descriptor (expected { tier, rank } numbers)`;
  }
  return null;
}

function validateCategories(graph, category = CATEGORY) {
  const failures = [];
  const checked = new Map();
  const checkDescriptor = (name) => {
    if (checked.has(name)) return checked.get(name);
    const descriptor = category.get(name);
    let failure = null;
    if (!descriptor) failure = `${name} has no category descriptor`;
    else failure = descriptorFailure(name, descriptor);
    checked.set(name, failure);
    return failure;
  };
  for (const [name, deps] of graph) {
    const ownerFailure = checkDescriptor(name);
    if (ownerFailure) {
      failures.push(ownerFailure);
      continue;
    }
    const owner = category.get(name);
    for (const dep of deps) {
      const targetFailure = checkDescriptor(dep);
      if (targetFailure) {
        failures.push(`${name} depends on ${dep}, which has no valid category descriptor`);
        continue;
      }
      const target = category.get(dep);
      if (target.tier > owner.tier) {
        failures.push(`${name} crosses upward from tier ${owner.tier} to tier ${target.tier} via ${dep}`);
      } else if (target.tier === owner.tier && target.rank >= owner.rank) {
        failures.push(`${name} has an intra-tier backward/sibling edge to ${dep} (tier ${owner.tier})`);
      }
    }
  }
  return failures;
}

function packageJsons() {
  const out = [];
  for (const group of ["packages", "apps"]) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(base, entry.name, "package.json");
      if (existsSync(file)) out.push(file);
    }
  }
  return out;
}

function workspaceDeps(pkg) {
  const out = new Set();
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const [name, spec] of Object.entries(pkg[section] ?? {})) {
      if (typeof spec === "string" && spec.startsWith("workspace:")) out.add(name);
    }
  }
  return out;
}

// --- import graph ---------------------------------------------------------
// Source comments and strings are tokenized so a package name mentioned in a
// comment, log message, or string literal cannot disguise a dead dependency.
// Static imports/exports, `import type`, dynamic `import()`, and `require()`
// are classified as runtime vs type-only.

/** Tokenize enough JavaScript/TypeScript to find module specifiers accurately
 * enough for dependency accounting (comments ignored, strings decoded,
 * template literals skipped). */
export function tokenizeSource(source) {
  const tokens = [];
  const n = source.length;
  const isIdStart = (c) => /[A-Za-z_$]/.test(c);
  const isId = (c) => /[A-Za-z0-9_$]/.test(c);
  let i = 0;
  const skipString = (quote) => {
    let value = "";
    i += 1;
    while (i < n) {
      const c = source[i];
      if (c === "\\") {
        const next = source[i + 1] ?? "";
        if (next === "n") value += "\n";
        else if (next === "r") value += "\r";
        else if (next === "t") value += "\t";
        else value += next;
        i += 2;
        continue;
      }
      if (c === quote) {
        i += 1;
        break;
      }
      value += c;
      i += 1;
    }
    return value;
  };
  const skipTemplate = () => {
    i += 1;
    let depth = 0;
    while (i < n) {
      const c = source[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (depth === 0) {
        if (c === "`") {
          i += 1;
          return;
        }
        if (c === "$" && source[i + 1] === "{") {
          depth = 1;
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      // Inside a ${...} expression: skip nested strings/templates/comments.
      if (c === '"' || c === "'") {
        skipString(c);
        continue;
      }
      if (c === "`") {
        skipTemplate();
        continue;
      }
      if (c === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < n && source[i] !== "\n") i += 1;
        continue;
      }
      if (c === "/" && source[i + 1] === "*") {
        i += 2;
        while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
        i += 2;
        continue;
      }
      if (c === "{") depth += 1;
      else if (c === "}") depth -= 1;
      i += 1;
    }
  };
  while (i < n) {
    const c = source[i];
    if (c === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      tokens.push({ type: "string", value: skipString(c) });
      continue;
    }
    if (c === "`") {
      skipTemplate();
      tokens.push({ type: "template", value: "`" });
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isId(source[j])) j += 1;
      tokens.push({ type: "word", value: source.slice(i, j) });
      i = j;
      continue;
    }
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    tokens.push({ type: "punct", value: c });
    i += 1;
  }
  return tokens;
}

/** Scan a module for import/export/require specifiers. Each result carries
 * whether the reference is erased at runtime (`import type` / `export type`). */
export function scanModuleSpecifiers(source) {
  const tokens = tokenizeSource(source);
  const out = [];
  const isString = (t) => t?.type === "string";
  const isPunct = (t, value) => t?.type === "punct" && t.value === value;
  const isWord = (t, value) => t?.type === "word" && t.value === value;
  const precededByDot = (i) => isPunct(tokens[i - 1], ".");

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "word") continue;

    if (token.value === "import") {
      if (precededByDot(i)) continue;
      let j = i + 1;
      if (isPunct(tokens[j], ".")) continue; // import.meta
      if (isPunct(tokens[j], "(")) {
        if (isString(tokens[j + 1]) && (isPunct(tokens[j + 2], ")") || isPunct(tokens[j + 2], ","))) {
          // `typeof import("pkg")` is a TypeScript type query, erased at runtime.
          const kind = isWord(tokens[i - 1], "typeof") ? "type" : "runtime";
          out.push({ specifier: tokens[j + 1].value, kind, form: "dynamic" });
        }
        continue;
      }
      let kind = "runtime";
      let form = "static";
      if (isWord(tokens[j], "type") && !isWord(tokens[j + 1], "from")) {
        kind = "type";
        form = "type";
        j += 1;
      }
      if (isString(tokens[j])) {
        out.push({ specifier: tokens[j].value, kind, form: "side-effect" });
        continue;
      }
      for (let k = j; k < Math.min(tokens.length, i + 500); k += 1) {
        const t = tokens[k];
        if (isWord(t, "from")) {
          if (isString(tokens[k + 1])) out.push({ specifier: tokens[k + 1].value, kind, form });
          break;
        }
        if (isPunct(t, ";") || isPunct(t, "=")) break;
        if (t.type === "word" && ["import", "export", "const", "let", "var", "function", "class", "return"].includes(t.value)) {
          break;
        }
      }
      continue;
    }

    if (token.value === "export") {
      if (precededByDot(i)) continue;
      let j = i + 1;
      let kind = "runtime";
      let form = "static";
      if (isWord(tokens[j], "type")) {
        kind = "type";
        form = "type";
        j += 1;
      }
      if (isPunct(tokens[j], "*")) {
        j += 1;
        if (isWord(tokens[j], "as")) j += 2;
      } else if (isPunct(tokens[j], "{")) {
        let depth = 1;
        j += 1;
        while (j < tokens.length && depth > 0) {
          if (isPunct(tokens[j], "{")) depth += 1;
          else if (isPunct(tokens[j], "}")) depth -= 1;
          j += 1;
        }
      } else if (!isWord(tokens[j], "from")) {
        continue;
      }
      if (isWord(tokens[j], "from") && isString(tokens[j + 1])) {
        out.push({ specifier: tokens[j + 1].value, kind, form });
      }
      continue;
    }

    if (token.value === "require") {
      if (precededByDot(i)) continue;
      if (isWord(tokens[i - 1], "function")) continue;
      if (
        isPunct(tokens[i + 1], "(") &&
        isString(tokens[i + 2]) &&
        isPunct(tokens[i + 3], ")")
      ) {
        out.push({ specifier: tokens[i + 2].value, kind: "runtime", form: "require" });
      }
    }
  }
  return out;
}

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

/** Package name for a bare import specifier, or null for relative / builtin /
 * URL / path-alias specifiers. */
export function importedPackageName(specifier) {
  if (!specifier) return null;
  if (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("#") ||
    specifier.startsWith("node:") ||
    specifier.startsWith("file:") ||
    specifier.startsWith("data:") ||
    BUILTINS.has(specifier)
  ) {
    return null;
  }
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }
  return specifier.split("/")[0];
}

function walkSourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "coverage") continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walkSourceFiles(p, out);
    else if (/\.(ts|tsx|js|mjs|cjs|jsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

function readPackageNames(pkg) {
  const declared = new Map();
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const name of Object.keys(pkg[section] ?? {})) {
      if (!declared.has(name)) declared.set(name, []);
      declared.get(name).push(section);
    }
  }
  return declared;
}

/** Analyze a package's actual import graph against its declared deps. */
export function analyzePackageImports(pkgDir, pkg, options = {}) {
  const rootDependencies = options.rootDependencies ?? new Set();
  const declared = readPackageNames(pkg);
  const used = new Map();
  for (const file of [...walkSourceFiles(join(pkgDir, "src")), ...walkSourceFiles(join(pkgDir, "test"))]) {
    const source = readFileSync(file, "utf8");
    for (const imp of scanModuleSpecifiers(source)) {
      const name = importedPackageName(imp.specifier);
      if (!name || name === pkg.name) continue;
      if (!used.has(name)) {
        used.set(name, { runtime: false, typeOnly: true, files: new Set() });
      }
      const entry = used.get(name);
      if (imp.kind === "runtime") {
        entry.runtime = true;
        entry.typeOnly = false;
      }
      entry.files.add(file);
    }
  }
  const declaredWorkspace = [...declared.keys()].filter((name) => {
    for (const section of declared.get(name)) {
      const spec = pkg[section]?.[name];
      if (typeof spec === "string" && spec.startsWith("workspace:")) return true;
    }
    return false;
  });
  const unusedWorkspace = declaredWorkspace.filter((name) => !used.has(name)).sort();
  const undeclaredWorkspace = [...used.keys()]
    .filter((name) => name.startsWith("@codepilot/") && !declared.has(name))
    .sort();
  const missingExternal = [...used.entries()]
    .filter(([name, entry]) => !name.startsWith("@codepilot/") && !declared.has(name) && !rootDependencies.has(name) && entry.runtime)
    .map(([name]) => name)
    .sort();
  return {
    used,
    unusedWorkspace,
    undeclaredWorkspace,
    missingExternal,
    declared,
  };
}

/** Every declared workspace dependency must be imported somewhere in the
 * package's own source or tests. A declaration no import mentions is dead
 * coupling that keeps an artificial edge in the DAG. */
function unusedWorkspaceDeps(pkgDir, pkg, rootDependencies) {
  return analyzePackageImports(pkgDir, pkg, { rootDependencies }).unusedWorkspace;
}

export function validate(graph, options = {}) {
  const failures = [];
  const category = options.category ?? CATEGORY;
  const allowedMap = options.allowed ?? ALLOWED;
  for (const [name, deps] of graph) {
    const allowed = allowedMap.get(name);
    if (!allowed) {
      if (!APP_PACKAGES.has(name)) {
        failures.push(`${name} has no ALLOWED workspace-dependency entry`);
      }
      continue;
    }
    for (const dep of deps) {
      if (!allowed.has(dep)) {
        failures.push(`${name} may not depend on ${dep}; allowed: ${[...allowed].join(", ") || "(none)"}`);
      }
    }
  }
  failures.push(...validateCategories(graph, category));

  // Cycle detection over every workspace package, apps included.
  const visiting = new Set();
  const done = new Set();
  const stack = [];
  const visit = (name) => {
    if (done.has(name)) return;
    if (visiting.has(name)) {
      const at = stack.indexOf(name);
      failures.push(`workspace dependency cycle: ${[...stack.slice(at), name].join(" -> ")}`);
      return;
    }
    visiting.add(name);
    stack.push(name);
    for (const dep of graph.get(name) ?? []) {
      if (graph.has(dep)) visit(dep);
    }
    stack.pop();
    visiting.delete(name);
    done.add(name);
  };
  for (const name of graph.keys()) visit(name);
  return failures;
}

// In-memory self-tests: duplicate map keys overwriting kernel/platform rows,
// Set-valued category descriptors, skipped unknown owners/targets, and
// comment-only "dependencies" must all fail.
{
  const expectFailure = (label, fn, needle) => {
    let caught = false;
    try {
      const failures = fn();
      if (!failures.some((x) => x.includes(needle))) {
        throw new Error(`expected failure containing ${JSON.stringify(needle)}, got ${JSON.stringify(failures)}`);
      }
      caught = true;
    } catch (err) {
      if (!caught) throw new Error(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  let duplicateCaught = false;
  try {
    uniqueMap("self-test", [["x", 1], ["x", 2]]);
  } catch {
    duplicateCaught = true;
  }
  if (!duplicateCaught) throw new Error("package-direction self-test did not reject duplicate map keys");

  const kernelAllowed = ALLOWED.get("@codepilot/kernel");
  for (const dep of ["@codepilot/mcp", "@codepilot/platform", "@codepilot/sandbox", "@codepilot/contracts", "@codepilot/hooks"]) {
    if (!kernelAllowed?.has(dep)) {
      throw new Error(`package-direction self-test: kernel ALLOWED lost ${dep} to a duplicate-key overwrite`);
    }
  }
  for (const name of ["@codepilot/platform", "@codepilot/kernel", "@codepilot/config", "@codepilot/session"]) {
    const descriptor = CATEGORY.get(name);
    if (!descriptor || typeof descriptor !== "object" || typeof descriptor.tier !== "number" || typeof descriptor.rank !== "number" || Array.isArray(descriptor) || descriptor instanceof Set) {
      throw new Error(`package-direction self-test: ${name} category descriptor is not { tier, rank }`);
    }
  }
  for (const name of ALLOWED.keys()) {
    if (!CATEGORY.has(name)) throw new Error(`package-direction self-test: ${name} has ALLOWED but no CATEGORY`);
    for (const dep of ALLOWED.get(name)) {
      if (!CATEGORY.has(dep)) throw new Error(`package-direction self-test: ${name} allows uncategorized ${dep}`);
    }
  }
  // Every row in ALLOWED and CATEGORY must be kept in sync with the package set
  // once the real graph is loaded (checked below), but also ensure validation
  // rejects missing owners/targets rather than silently skipping them.
  const unknownOwner = validate(new Map([["@codepilot/unknown", new Set()]]));
  if (!unknownOwner.some((x) => x.includes("has no category descriptor"))) {
    throw new Error("package-direction self-test did not reject a package with no category owner");
  }
  const unknownTarget = validate(new Map([["@codepilot/contracts", new Set(["@codepilot/unknown"])]]));
  if (!unknownTarget.some((x) => x.includes("no valid category descriptor"))) {
    throw new Error("package-direction self-test did not reject a dependency with no category target");
  }
  const badDescriptor = validate(new Map([["@codepilot/contracts", new Set()]]), {
    category: new Map([["@codepilot/contracts", new Set(["@codepilot/unknown"])]]),
  });
  if (!badDescriptor.some((x) => x.includes("invalid category descriptor"))) {
    throw new Error("package-direction self-test did not reject a non-{tier,rank} category descriptor");
  }

  expectFailure(
    "upward leaf dependency",
    () =>
      validate(
        new Map([
          ["@codepilot/contracts", new Set(["@codepilot/core"])],
          ["@codepilot/core", new Set()],
        ]),
      ),
    "may not depend",
  );
  expectFailure(
    "cycle",
    () =>
      validate(
        new Map([
          ["@codepilot/contracts", new Set(["@codepilot/core"])],
          ["@codepilot/core", new Set(["@codepilot/contracts"])],
        ]),
      ),
    "cycle",
  );
  expectFailure(
    "upward category",
    () =>
      validate(
        new Map([
          ["@codepilot/trust", new Set(["@codepilot/agentloop"])],
          ["@codepilot/agentloop", new Set()],
        ]),
      ),
    "crosses upward",
  );
  expectFailure(
    "intra-tier inversion",
    () =>
      validate(
        new Map([
          ["@codepilot/session-store", new Set(["@codepilot/workspace"])],
          ["@codepilot/workspace", new Set()],
        ]),
      ),
    "intra-tier",
  );

  // Import scanner negative fixtures: comments/strings do not count; type-only,
  // dynamic, require and export-from are classified.
  const fixture = `
    // import { fake } from "@codepilot/comment-only";
    const text = "@codepilot/string-only";
    import type { A } from "@codepilot/type-only";
    import { b } from "@codepilot/runtime";
    export type { C } from "@codepilot/export-type";
    export { d } from "@codepilot/export-runtime";
    const e = await import("@codepilot/dynamic");
    const f = require("@codepilot/required");
  `;
  const scanned = new Map(scanModuleSpecifiers(fixture).map((x) => [x.specifier, x.kind]));
  if (scanned.has("@codepilot/comment-only") || scanned.has("@codepilot/string-only")) {
    throw new Error("package-direction self-test: import scanner counted a comment or string literal");
  }
  const expectedKinds = {
    "@codepilot/type-only": "type",
    "@codepilot/runtime": "runtime",
    "@codepilot/export-type": "type",
    "@codepilot/export-runtime": "runtime",
    "@codepilot/dynamic": "runtime",
    "@codepilot/required": "runtime",
  };
  for (const [spec, kind] of Object.entries(expectedKinds)) {
    if (scanned.get(spec) !== kind) {
      throw new Error(`package-direction self-test: ${spec} classified as ${scanned.get(spec)} instead of ${kind}`);
    }
  }
  // Unused detection must operate on parsed imports, not substring matches.
  const analysis = analyzePackageImports(
    join(root, "packages", "contracts"),
    {
      name: "@codepilot/contracts",
      dependencies: { "@codepilot/platform": "workspace:*" },
    },
  );
  if (!analysis.unusedWorkspace.includes("@codepilot/platform")) {
    throw new Error("package-direction self-test: unused workspace dependency was not detected");
  }
  const fixtureRoot = mkdtempSync(join(tmpdir(), "cp-pkg-direction-"));
  try {
    mkdirSync(join(fixtureRoot, "src"), { recursive: true });
    writeFileSync(
      join(fixtureRoot, "src", "entry.ts"),
      '// @codepilot/comment-only is mentioned only in this comment\n' +
        'const prose = "@codepilot/string-only";\n' +
        'import { x } from "@codepilot/undeclared";\n' +
        'import type { T } from "@codepilot/type-only";\n' +
        'import type { X } from "@types/type-only";\n' +
        'export const y = await import("left-pad");\n' +
        "export { prose, x };\n" +
        "export type { T };\n",
    );
    const fixtureAnalysis = analyzePackageImports(fixtureRoot, {
      name: "@codepilot/fixture",
      dependencies: {
        "@codepilot/comment-only": "workspace:*",
        "@codepilot/string-only": "workspace:*",
        "@codepilot/type-only": "workspace:*",
      },
    });
    for (const dep of ["@codepilot/comment-only", "@codepilot/string-only"]) {
      if (!fixtureAnalysis.unusedWorkspace.includes(dep)) {
        throw new Error(`package-direction self-test did not flag comment/string-only dependency ${dep}`);
      }
    }
    if (fixtureAnalysis.unusedWorkspace.includes("@codepilot/type-only")) {
      throw new Error("package-direction self-test treated a type-only import as unused");
    }
    if (!fixtureAnalysis.undeclaredWorkspace.includes("@codepilot/undeclared")) {
      throw new Error("package-direction self-test did not report an undeclared workspace import");
    }
    if (!fixtureAnalysis.missingExternal.includes("left-pad")) {
      throw new Error("package-direction self-test did not report an undeclared runtime external import");
    }
    if (fixtureAnalysis.missingExternal.includes("@types/type-only")) {
      throw new Error("package-direction self-test reported a type-only external import as a runtime dependency");
    }
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

// Real tree checks: ALLOWED/CATEGORY must stay in sync with what exists on disk.
const graph = new Map();
const pkgEntries = [];
for (const file of packageJsons()) {
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  if (!pkg.name) continue;
  graph.set(pkg.name, workspaceDeps(pkg));
  pkgEntries.push({ file, pkg });
}
const failures = validate(graph);
for (const name of ALLOWED.keys()) {
  if (!graph.has(name)) failures.push(`${name} has an ALLOWED entry but no workspace package.json`);
}
for (const name of CATEGORY.keys()) {
  if (!graph.has(name)) failures.push(`${name} has a CATEGORY entry but no workspace package.json`);
}
const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const rootDependencies = new Set([
  ...Object.keys(rootPkg.dependencies ?? {}),
  ...Object.keys(rootPkg.devDependencies ?? {}),
]);
for (const { file, pkg } of pkgEntries) {
  if (!pkg.name || !pkg.name.startsWith("@codepilot/")) continue;
  const dir = dirname(file);
  const analysis = analyzePackageImports(dir, pkg, { rootDependencies });
  for (const dep of analysis.unusedWorkspace) {
    failures.push(`${pkg.name} declares unused workspace dependency ${dep}`);
  }
  for (const dep of analysis.undeclaredWorkspace) {
    failures.push(`${pkg.name} imports undeclared workspace dependency ${dep}`);
  }
  for (const dep of analysis.missingExternal) {
    failures.push(`${pkg.name} imports undeclared external dependency ${dep}`);
  }
}
if (failures.length > 0) {
  console.error(`package direction gate violated:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log(`package direction: clean (${graph.size} workspace packages)`);
