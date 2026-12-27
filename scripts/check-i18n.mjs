#!/usr/bin/env node
// i18n audit across every client. Zero-tolerance for broken references and
// reverse-hardcoding; TUI hardcoded UI copy is tracked as an explicit baseline
// so the gate reports the known localization gap instead of pretending it is
// translated.
//
// Checks:
//  1. Every static `t("literal")` / `nls("literal")` exists in the table its
//     client actually uses: Web → apps/web/src/zh*, TUI/ui-kit/desktop →
//     packages/ui-kit/src/locale.ts (ZH), VS Code → apps/vscode/src/nls.ts.
//  2. No CJK string literals in Web logic layers (state/, settings/*.ts).
//  3. Web component JSX text sentences must be inside t().
//  4. TUI hardcoded user-facing JSX text / sentence literals must be in the
//     explicit baseline `scripts/i18n-tui-allowlist.json`; new hardcoded
//     strings fail the gate. TUI `t()` keys must exist in the shared ui-kit
//     table with a real Chinese translation (not an English passthrough).
//  5. IDEA resource bundles: every English key exists in zh_CN.
//
// Usage: node scripts/check-i18n.mjs [--write-tui-allowlist]
//   (exit 1 on any violation)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webSrc = path.join(root, "apps/web/src");
const tuiSrc = path.join(root, "apps/tui/src");
const uiKitSrc = path.join(root, "packages/ui-kit/src");
const vscodeSrc = path.join(root, "apps/vscode/src");
const desktopSrc = path.join(root, "apps/desktop/src");
const tuiAllowlistPath = path.join(root, "scripts/i18n-tui-allowlist.json");
const writeAllowlist = process.argv.includes("--write-tui-allowlist");

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && !/node_modules|dist|coverage/.test(e.name)) walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

function decodeLiteral(raw) {
  return raw.replace(/\\(["'\\])/g, "$1");
}

/** Keys declared as object properties in a TS source slice. Handles double-,
 * single-quoted, and identifier keys. */
function objectKeys(source) {
  const keys = new Set();
  for (const m of source.matchAll(/^\s*(?:"((?:[^"\\]|\\.)+)"|'((?:[^'\\]|\\.)+)'|([A-Za-z_$]\w*))\s*:/gm)) {
    keys.add(decodeLiteral(m[1] ?? m[2] ?? m[3]));
  }
  return keys;
}

function blockAfter(source, marker) {
  const idx = source.indexOf(marker);
  return idx >= 0 ? source.slice(idx) : "";
}

function tableKeys(files, marker) {
  const keys = new Set();
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const src = fs.readFileSync(file, "utf8");
    for (const key of objectKeys(marker ? blockAfter(src, marker) : src)) keys.add(key);
  }
  return keys;
}

/** Parse string-keyed entries of a TS object literal block into a key → value map. */
function tableValues(file, marker) {
  const values = new Map();
  if (!fs.existsSync(file)) return values;
  const src = blockAfter(fs.readFileSync(file, "utf8"), marker);
  const re =
    /^\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([A-Za-z_$][\w$]*))\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/gm;
  for (const m of src.matchAll(re)) {
    const key = decodeLiteral(m[1] ?? m[2] ?? m[3]);
    values.set(key, decodeLiteral(m[4] ?? m[5] ?? ""));
  }
  return values;
}

const zhKeys = new Set([
  ...tableKeys([path.join(webSrc, "zh.ts")], "export const ZH"),
  ...tableKeys([path.join(webSrc, "zhBase.ts")], "export const ZH_BASE"),
]);
const uiKeys = tableKeys([path.join(uiKitSrc, "locale.ts")], "export const ZH");
const uiValues = tableValues(path.join(uiKitSrc, "locale.ts"), "export const ZH");
const vscodeKeys = tableKeys([path.join(vscodeSrc, "nls.ts")], "const ZH");

let violations = 0;

/** Check every static call to `name("literal")` against its client table. */
function checkCalls(label, dirs, callName, keys, skipFiles = []) {
  const missing = new Map();
  for (const dir of dirs) {
    const abs = path.join(root, dir);
    for (const f of walk(abs)) {
      if (skipFiles.some((re) => re.test(f))) continue;
      if (f.endsWith("locale.ts") || f.endsWith("nls.ts")) continue;
      const s = fs.readFileSync(f, "utf8");
      const re = new RegExp(`\\b${callName}\\(\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'((?:[^'\\\\]|\\\\.)*)')`, "g");
      for (const m of s.matchAll(re)) {
        const key = decodeLiteral(m[1] ?? m[2]);
        if (!keys.has(key)) {
          if (!missing.has(key)) missing.set(key, []);
          missing.get(key).push(path.relative(root, f));
        }
      }
    }
  }
  if (missing.size) {
    violations += missing.size;
    console.log(`missing ${label} keys (${missing.size}):`);
    for (const [k, files] of missing) console.log(`  ${JSON.stringify(k)}  ::  ${files[0]}`);
  }
}

// --- check 1: missing keys against each client's actual table ---------------
checkCalls("web zh", ["apps/web/src"], "t", zhKeys, [/apps[\\/]web[\\/]src[\\/](zh|zhBase|i18n)\.ts$/]);
checkCalls("shared ui-kit zh", ["apps/tui/src", "apps/desktop/src", "packages/ui-kit/src"], "t", uiKeys, [/apps[\\/]tui[\\/]src[\\/]i18n\.ts$/]);
checkCalls("shared ui-kit zh", ["apps/vscode/src"], "t", uiKeys);
checkCalls("vscode zh", ["apps/vscode/src"], "nls", vscodeKeys);

// --- check 1b: TUI t() keys must carry real shared zh translations -----------
const TECHNICAL_IDENTICAL_ZH = new Set(["Bash", "Glob", "Grep", "sk-…"]);
const cjkText = /[\u4e00-\u9fff]/;
const tuiCallRe = /\bt\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g;
const tuiTranslationProblems = new Map();
for (const f of walk(tuiSrc)) {
  if (f.endsWith("i18n.ts")) continue;
  const s = fs.readFileSync(f, "utf8");
  for (const m of s.matchAll(tuiCallRe)) {
    const key = decodeLiteral(m[1] ?? m[2]);
    if (!uiKeys.has(key) || tuiTranslationProblems.has(key)) continue;
    const zh = uiValues.get(key) ?? "";
    if (!zh.trim()) {
      tuiTranslationProblems.set(key, { file: path.relative(root, f), issue: "empty shared zh translation" });
    } else if (!cjkText.test(zh) && !TECHNICAL_IDENTICAL_ZH.has(key)) {
      tuiTranslationProblems.set(key, { file: path.relative(root, f), issue: "shared zh translation is still English" });
    }
  }
}
if (tuiTranslationProblems.size) {
  violations += tuiTranslationProblems.size;
  console.log(`untranslated TUI t() keys (${tuiTranslationProblems.size}):`);
  for (const [key, info] of tuiTranslationProblems) {
    console.log(`  ${JSON.stringify(key)}  ::  ${info.file}  (${info.issue})`);
  }
}

// --- check 3: Web sentence literals outside t() ------------------------------
const SENTENCE = /^(?:[A-Z][a-z]+(?:\s+[a-z]+){2,}|[A-Z][^.!?]{12,}[.!?])$/;
const jsxText = />([A-Z][^<>{}]{8,})</g;
for (const f of walk(webSrc)) {
  if (/zh(Base)?\.ts$|i18n\.ts$/.test(f)) continue;
  if (!f.endsWith(".tsx")) continue;
  const s = fs.readFileSync(f, "utf8");
  for (const m of s.matchAll(jsxText)) {
    const text = m[1].trim();
    if (!SENTENCE.test(text)) continue;
    if (s.includes(`t("${text}")`) || s.includes(`t('${text}')`)) continue;
    violations += 1;
    console.log(`untranslated sentence: ${path.relative(root, f)}  ${JSON.stringify(text).slice(0, 80)}`);
  }
}

// --- check 4: TUI hardcoded user-facing strings (explicit baseline) ---------
function collectTuiHardcodedStrings() {
  const found = new Map();
  const add = (file, text) => {
    const trimmed = text.replace(/\s+/g, " ").trim();
    if (trimmed.length < 3 || trimmed.length > 240) return;
    if (!/[A-Za-z]{2}/.test(trimmed)) return;
    if (!found.has(trimmed)) found.set(trimmed, new Set());
    found.get(trimmed).add(path.relative(root, file));
  };
  const looksUserFacing = (text) => {
    if (text.length < 4 || text.length > 240) return false;
    if (!/[A-Za-z]{2}/.test(text) || !/\s/.test(text)) return false;
    if (!/^(?:[A-Z(]|[a-z]+\.\.\.|running|starting|type )/.test(text)) return false;
    if (/^[A-Za-z0-9_.-]+\.(ts|tsx|js|mjs|json|md|jsx)$/.test(text)) return false;
    if (/^(?:\.{0,2}\/|\/|~\/|[a-z]+:\/\/)/.test(text)) return false;
    return true;
  };
  for (const f of walk(tuiSrc)) {
    if (!/\.(tsx|ts)$/.test(f)) continue;
    const sourceText = fs.readFileSync(f, "utf8");
    const kind = f.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(f, sourceText, ts.ScriptTarget.Latest, true, kind);
    const visit = (node, translateArg = false) => {
      const isCall = ts.isCallExpression(node);
      const callee = isCall ? node.expression : undefined;
      const isTranslateCall =
        isCall &&
        ((ts.isIdentifier(callee) && callee.text === "t") ||
          (ts.isIdentifier(callee) && callee.text === "nls"));
      if (isCall) {
        if (isTranslateCall && node.arguments.length > 0) {
          // Skip the translation key argument itself.
          for (let i = 1; i < node.arguments.length; i += 1) visit(node.arguments[i]);
          visit(node.expression, false);
          return;
        }
      }
      if (ts.isJsxText(node)) {
        const text = node.text.replace(/\s+/g, " ").trim();
        if (/[A-Za-z]{2}/.test(text) && looksUserFacing(text)) add(f, text);
        return;
      }
      if (!translateArg && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
        const parent = node.parent;
        const skipParent =
          ts.isImportDeclaration(parent) ||
          ts.isExportDeclaration(parent) ||
          ts.isExternalModuleReference(parent) ||
          ts.isLiteralTypeNode(parent) ||
          ts.isPropertyAssignment(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isImportSpecifier(parent) ||
          ts.isExportSpecifier(parent) ||
          (ts.isCallExpression(parent) && parent.expression === node);
        if (!skipParent) {
          const text = node.text.replace(/\s+/g, " ").trim();
          if (looksUserFacing(text)) add(f, text);
        }
      }
      ts.forEachChild(node, (child) => visit(child, translateArg));
    };
    visit(sf);
  }
  return found;
}

const tuiHardcoded = collectTuiHardcodedStrings();
if (writeAllowlist) {
  fs.writeFileSync(tuiAllowlistPath, `${JSON.stringify([...tuiHardcoded.keys()].sort(), null, 2)}\n`);
  console.log(`wrote ${tuiHardcoded.size} TUI hardcoded strings → ${path.relative(root, tuiAllowlistPath)}`);
}
let tuiBaseline = new Set();
if (fs.existsSync(tuiAllowlistPath)) {
  const parsed = JSON.parse(fs.readFileSync(tuiAllowlistPath, "utf8"));
  if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== "string")) {
    violations += 1;
    console.log(`invalid TUI allowlist: ${path.relative(root, tuiAllowlistPath)} must be a JSON string array`);
  } else {
    tuiBaseline = new Set(parsed);
  }
} else if (!writeAllowlist) {
  violations += 1;
  console.log(`missing TUI hardcoded-copy baseline: ${path.relative(root, tuiAllowlistPath)}`);
}
const newTuiStrings = [...tuiHardcoded.keys()].filter((s) => !tuiBaseline.has(s)).sort();
for (const s of newTuiStrings) {
  violations += 1;
  const files = [...(tuiHardcoded.get(s) ?? [])].sort();
  console.log(`untranslated TUI string: ${path.relative(root, files[0])}  ${JSON.stringify(s).slice(0, 100)}`);
}
const staleTuiEntries = [...tuiBaseline].filter((s) => !tuiHardcoded.has(s)).sort();
if (!writeAllowlist) {
  for (const s of staleTuiEntries) {
    violations += 1;
    console.log(`stale TUI allowlist entry (string no longer present): ${JSON.stringify(s).slice(0, 100)}`);
  }
}

// --- IDEA resource bundles ---------------------------------------------------
const ideaEn = path.join(root, "apps/idea/src/main/resources/messages/CodePilotBundle.properties");
const ideaZh = path.join(root, "apps/idea/src/main/resources/messages/CodePilotBundle_zh_CN.properties");
if (fs.existsSync(ideaEn) && fs.existsSync(ideaZh)) {
  const keys = (file) =>
    new Set(
      fs
        .readFileSync(file, "utf8")
        .split("\n")
        .map((line) => line.split("=")[0]?.trim())
        .filter((k) => k && !k.startsWith("#")),
    );
  const en = keys(ideaEn);
  const zh = keys(ideaZh);
  for (const k of en) {
    if (!zh.has(k)) {
      violations += 1;
      console.log(`IDEA missing zh key: ${k}`);
    }
  }
}

// --- check 2: reverse hardcoding --------------------------------------------
const cjk = /[一-鿿]/;
for (const f of walk(webSrc)) {
  if (!/state\/|settings\/[^/]+\.ts$/.test(f) || /\.tsx$/.test(f)) continue;
  if (/zh(Base)?\.ts$/.test(f)) continue;
  const s = fs.readFileSync(f, "utf8");
  for (const m of s.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    if (cjk.test(m[1])) {
      violations += 1;
      console.log(`reverse-hardcoded CJK: ${path.relative(root, f)}  ${JSON.stringify(m[1]).slice(0, 60)}`);
    }
  }
}

// --- report ------------------------------------------------------------------
if (tuiHardcoded.size > 0 && !writeAllowlist) {
  console.log(
    `TUI localization gap: ${tuiHardcoded.size} hardcoded UI string(s) remain in ${path.relative(root, tuiAllowlistPath)} ` +
      "(baseline prevents growth; translate or document each remaining technical/owned entry)",
  );
}
if (violations) {
  console.log(`\ni18n audit: ${violations} violation(s)`);
  process.exit(1);
}
console.log(
  `i18n audit: clean (${zhKeys.size} web zh keys, ${uiKeys.size} shared zh keys, ` +
    `${vscodeKeys.size} vscode zh keys, ${tuiHardcoded.size} TUI hardcoded strings remaining)`,
);
