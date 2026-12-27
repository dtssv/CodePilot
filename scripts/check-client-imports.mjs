#!/usr/bin/env node
// Clients must not pull engine internals or engine runtime APIs. `@codepilot/core`
// may only be imported with `import type` / type queries in client runtime code;
// every capability, config write, and runtime helper belongs on the protocol.
//
// Process entrypoints that legitimately host the engine in-process (TUI CLI
// bootstrap, Desktop Electron main/preload) are explicitly allowlisted below.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

const CLIENT_ROOTS = [
  join(root, "apps", "tui", "src"),
  join(root, "apps", "web", "src"),
  join(root, "apps", "vscode", "src"),
  join(root, "apps", "desktop", "src"),
];

const FORBIDDEN_INTERNALS = [
  "@codepilot/core/src/",
  "@codepilot/core/session",
  "@codepilot/core/agent",
  "@codepilot/core/tools",
  "@codepilot/sandbox/",
  "@codepilot/permissions/",
  "@codepilot/session-store/",
];

/** Runtime `@codepilot/core` allowlist: non-renderer process entrypoints only. */
const RUNTIME_CORE_ALLOWLIST = new Map([
  ["apps/desktop/src/main.ts", "Desktop Electron main process entrypoint (not renderer/preload)"],
  ["apps/desktop/src/preload.ts", "Desktop preload bridge (non-renderer)"],
  ["apps/desktop/src/update.ts", "Desktop main-process update watcher helper imported only by main.ts"],
  ["apps/tui/src/cli.tsx", "TUI CLI process entrypoint (bootstrap/guards, not React UI)"],
  ["apps/tui/src/headless.ts", "TUI headless CLI adapter entrypoint (no React UI)"],
]);

function isClientCoreRuntime(spec) {
  return spec === "@codepilot/core" || spec.startsWith("@codepilot/core/");
}

// ---------------------------------------------------------------------------
// Lightweight lexer: enough to distinguish import/export/require specifiers and
// type-only versus runtime edges without false positives from comments/strings.
// ---------------------------------------------------------------------------

function tokenize(source) {
  const tokens = [];
  const n = source.length;
  let i = 0;
  const isIdStart = (c) => /[A-Za-z_$]/.test(c);
  const isId = (c) => /[A-Za-z0-9_$]/.test(c);
  const skipString = (quote) => {
    let value = "";
    i += 1;
    while (i < n) {
      const c = source[i];
      if (c === "\\") {
        const next = source[i + 1] ?? "";
        value += next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next;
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

/** Static import clause is type-only when explicitly `import type` or when
 * every named binding carries its own `type` modifier. */
function namedClauseIsTypeOnly(tokens) {
  if (tokens.length === 0) return false;
  if (tokens[0].type !== "punct" || tokens[0].value !== "{") return false;
  const last = tokens.at(-1);
  if (!last || last.type !== "punct" || last.value !== "}") return false;
  const inner = tokens.slice(1, -1);
  if (inner.length === 0) return true;
  // Split top-level entries on commas.
  const entries = [];
  let current = [];
  let depth = 0;
  for (const t of inner) {
    if (t.type === "punct" && (t.value === "{" || t.value === "(" || t.value === "[" || t.value === "<")) depth += 1;
    else if (t.type === "punct" && (t.value === "}" || t.value === ")" || t.value === "]" || t.value === ">")) depth -= 1;
    if (t.type === "punct" && t.value === "," && depth === 0) {
      entries.push(current);
      current = [];
      continue;
    }
    current.push(t);
  }
  if (current.length > 0) entries.push(current);
  return entries.every((entry) => entry.length > 1 && entry[0].type === "word" && entry[0].value === "type");
}

function scanModuleRefs(source) {
  const tokens = tokenize(source);
  const refs = [];
  const isString = (t) => t?.type === "string";
  const isPunct = (t, value) => t?.type === "punct" && t.value === value;
  const isWord = (t, value) => t?.type === "word" && t.value === value;
  const precededByDot = (i) => isPunct(tokens[i - 1], ".");

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "word") continue;

    if (token.value === "import") {
      if (precededByDot(i)) continue;
      if (isPunct(tokens[i + 1], ".")) continue; // import.meta
      if (isPunct(tokens[i + 1], "(")) {
        if (!isString(tokens[i + 2])) continue;
        const spec = tokens[i + 2].value;
        const close = tokens[i + 3];
        if (!isPunct(close, ")")) continue;
        const prev = tokens[i - 1];
        const after = tokens[i + 4];
        // `typeof import("pkg")` or `import("pkg").Type` inside a type position
        // (`x: import("pkg").T`, `type X = import("pkg").T`, `Promise<import(...).T>`).
        const typeAliasRhs =
          isPunct(prev, "=") && isWord(tokens[i - 3], "type");
        const typeQuery =
          isWord(prev, "typeof") ||
          typeAliasRhs ||
          (isPunct(after, ".") &&
            prev &&
            ((prev.type === "punct" && [":", "<", "|", "&", ",", "=>", "[", "("].includes(prev.value)) ||
              (prev.type === "word" && ["typeof", "keyof", "extends", "implements", "as", "satisfies", "is"].includes(prev.value))));
        refs.push({ specifier: spec, kind: typeQuery ? "type" : "runtime", form: "dynamic" });
        continue;
      }
      let start = i + 1;
      let explicitType = false;
      if (isWord(tokens[start], "type") && !isWord(tokens[start + 1], "from")) {
        explicitType = true;
        start += 1;
      }
      if (isString(tokens[start])) {
        refs.push({ specifier: tokens[start].value, kind: "runtime", form: "side-effect" });
        continue;
      }
      let from = -1;
      for (let k = start; k < Math.min(tokens.length, start + 500); k += 1) {
        if (isWord(tokens[k], "from")) {
          from = k;
          break;
        }
        if (isPunct(tokens[k], ";")) break;
      }
      if (from < 0 || !isString(tokens[from + 1])) continue;
      const clause = tokens.slice(start, from);
      const kind = explicitType || namedClauseIsTypeOnly(clause) ? "type" : "runtime";
      refs.push({ specifier: tokens[from + 1].value, kind, form: "static" });
      continue;
    }

    if (token.value === "export") {
      if (precededByDot(i)) continue;
      let j = i + 1;
      let explicitType = false;
      if (isWord(tokens[j], "type")) {
        explicitType = true;
        j += 1;
      }
      let clauseStart = j;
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
      if (!isWord(tokens[j], "from") || !isString(tokens[j + 1])) continue;
      const clause = tokens.slice(clauseStart, j);
      const kind = explicitType || namedClauseIsTypeOnly(clause) ? "type" : "runtime";
      refs.push({ specifier: tokens[j + 1].value, kind, form: "static" });
      continue;
    }

    if (token.value === "require") {
      if (precededByDot(i)) continue;
      if (isWord(tokens[i - 1], "function")) continue;
      if (isPunct(tokens[i + 1], "(") && isString(tokens[i + 2]) && isPunct(tokens[i + 3], ")")) {
        refs.push({ specifier: tokens[i + 2].value, kind: "runtime", form: "require" });
      }
    }
  }
  return refs;
}

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".d.ts")) yield full;
  }
}

export function scanClientImports(roots, scanRoot = root) {
  const failures = [];
  for (const clientRoot of roots) {
    for (const file of walk(clientRoot)) {
      const src = readFileSync(file, "utf8");
      const rel = relative(scanRoot, file).split("\\").join("/");
      const allowCore = RUNTIME_CORE_ALLOWLIST.has(rel);
      for (const ref of scanModuleRefs(src)) {
        const { specifier, kind } = ref;
        if (isClientCoreRuntime(specifier)) {
          if (kind === "runtime") {
            if (!allowCore) {
              failures.push(`[client-import] ${rel} runtime-imports @codepilot/core (${specifier}); move the operation onto a protocol RPC or use import type`);
            }
          }
          // Any core subpath import is still an engine internal leak.
          if (specifier !== "@codepilot/core") {
            failures.push(`[client-import] ${rel} imports engine internal ${specifier}`);
          }
          continue;
        }
        for (const forbidden of FORBIDDEN_INTERNALS) {
          if (specifier === forbidden || specifier.startsWith(forbidden)) {
            failures.push(`[client-import] ${rel} imports engine internal ${specifier}`);
          }
        }
      }
    }
  }
  return failures;
}

function selfTest() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "client-import-gate-"));
  try {
    const tuiSrc = join(fixtureRoot, "apps", "tui", "src");
    const desktopSrc = join(fixtureRoot, "apps", "desktop", "src");
    mkdirSync(tuiSrc, { recursive: true });
    mkdirSync(desktopSrc, { recursive: true });
    writeFileSync(join(tuiSrc, "badStatic.ts"), 'import { promote } from "@codepilot/core";\nexport const x = promote;\n');
    writeFileSync(join(tuiSrc, "badMixed.ts"), 'import { type Event, promote } from "@codepilot/core";\nexport const x = promote;\n');
    writeFileSync(join(tuiSrc, "badSideEffect.ts"), 'import "@codepilot/core";\n');
    writeFileSync(join(tuiSrc, "badDynamic.ts"), 'export async function load() { return await import("@codepilot/core"); }\n');
    writeFileSync(join(tuiSrc, "badInternal.ts"), 'import { x } from "@codepilot/sandbox/wrap.js";\nexport const y = x;\n');
    writeFileSync(join(tuiSrc, "clean.ts"), [
      'import type { Event } from "@codepilot/core";',
      'import { type PlanStep } from "@codepilot/core";',
      'export type Query = import("@codepilot/core").ToolInvocationLedgerEntry;',
      'export type Namespace = typeof import("@codepilot/core");',
      '// import { nope } from "@codepilot/core";',
      'const prose = "import { nope } from \\"@codepilot/core\\"";',
      "export const ok: Event | PlanStep | undefined = undefined as never;",
      "export const text = prose;",
    ].join("\n"));
    writeFileSync(join(desktopSrc, "main.ts"), 'import { app } from "@codepilot/core";\nexport const x = app;\n');
    const failures = scanClientImports([tuiSrc, desktopSrc], fixtureRoot);
    const expected = ["badStatic.ts", "badMixed.ts", "badSideEffect.ts", "badDynamic.ts", "badInternal.ts"];
    const errors = [];
    for (const name of expected) {
      if (!failures.some((f) => f.includes(name))) errors.push(`self-test: expected violation for ${name}`);
    }
    if (failures.some((f) => f.includes("clean.ts"))) errors.push("self-test: clean type-only fixture produced a violation");
    if (failures.some((f) => f.includes("main.ts"))) errors.push("self-test: allowlisted desktop main entrypoint produced a violation");
    return errors;
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const selfTestErrors = selfTest();
  if (selfTestErrors.length > 0) {
    console.error(`client import gate self-test failed:\n  - ${selfTestErrors.join("\n  - ")}`);
    process.exit(1);
  }
  const failures = scanClientImports(CLIENT_ROOTS, root);
  if (failures.length > 0) {
    console.error(`client import gate: ${failures.length} violation(s)`);
    for (const f of failures) console.error(f);
    process.exit(1);
  }
  console.log("client import gate: clean");
}
