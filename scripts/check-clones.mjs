// Cross-file TS clone detection ratchet. Method: normalising tokeniser
// (comments stripped, identifiers/literals collapsed to placeholders) →
// fixed-width token shingles → hash index → shingles shared across two or
// more files are clone evidence. Rename-clones are caught because the
// normaliser erases identifier identity; formatting-only variants are caught
// because whitespace never enters the token stream.
//
// Ratchet semantics follow the public-surface/unused-export gates: the
// baseline pins every known clone fingerprint, NEW clones fail the gate,
// `--update` rebaselines after a conscious act. Thresholds start loose
// (large shingle window) and tighten as the baseline burns down — "先宽后紧"
// tunes the gate, never the repair standard.
//
// Self-tests on a temp fixture on every run, same rationale as the arch gate.

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = join(root, "scripts", "clones-baseline.json");

/** Shingle width in normalised tokens. 50 tokens ≈ 8–15 lines of real logic —
 * far beyond incidental boilerplate similarity, loose enough to start honest. */
const SHINGLE_TOKENS = 50;

const KEYWORDS = new Set([
  "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue",
  "return", "throw", "try", "catch", "finally", "new", "delete", "typeof", "instanceof",
  "in", "of", "const", "let", "var", "function", "class", "extends", "super", "this",
  "import", "export", "from", "as", "async", "await", "yield", "static", "get", "set",
  "null", "undefined", "true", "false", "void", "interface", "type", "enum", "implements",
  "public", "private", "protected", "readonly", "abstract", "declare", "namespace",
]);

function isIdentStart(c) {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "$" || c.charCodeAt(0) > 127;
}
function isIdentChar(c) {
  return isIdentStart(c) || (c >= "0" && c <= "9");
}

/** Tokenise TS source into a normalised stream. Whitespace and comments vanish;
 * identifiers → "IDENT", strings/templates → "STR", numbers → "NUM", keywords
 * and punctuation survive verbatim. Clone copies mis-tokenise identically, so
 * regex-literal ambiguity is noise-neutral for matching purposes. */
// Precision: pure import/export-from lines are dependency wiring, not logic
// duplication — two files importing the same node builtins must not read as
// clones. Strip single-line forms before tokenizing (line count preserved so
// reported line numbers stay accurate). Multi-line import blocks can still
// shingle; that residue is accepted — single-line node-builtin imports were
// the observed false-positive class.
function stripImportLines(src) {
  const single = src
    .replace(/^\s*import\s+(?:type\s+)?[^\n]*?from\s*["'][^"']*["'];?\s*$/gm, "")
    .replace(/^\s*import\s+["'][^"']*["'];?\s*$/gm, "")
    .replace(/^\s*export\s+[^\n]*?from\s*["'][^"']*["'];?\s*$/gm, "");
  // Multi-line import/export blocks: an opening line that does NOT complete
  // the statement consumes lines until the closing `from "…"` line. Blank the
  // consumed lines in place so line numbers stay aligned.
  const lines = single.split("\n");
  let depth = 0;
  let inImport = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!inImport && /^(import|export)\s+(type\s+)?[{*]/.test(t) && !/from\s*["']/.test(t)) {
      inImport = true;
      lines[i] = "";
      continue;
    }
    if (inImport) {
      const closes = /from\s*["'][^"']*["']/.test(t);
      lines[i] = "";
      if (closes) inImport = false;
    }
  }
  return lines.join("\n");
}

function tokenize(src) {
  const tokens = [];
  const lines = []; // lines[i] = 1-based line of tokens[i], for reporting
  let line = 1;
  let i = 0;
  const n = src.length;
  const push = (tok) => { tokens.push(tok); lines.push(line); };
  while (i < n) {
    const c = src[i];
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === "\\") i++;
        if (i < n && src[i] === "\n") line++;
        i++;
      }
      i++;
      push("STR");
      continue;
    }
    if (c >= "0" && c <= "9") {
      while (i < n && /[0-9a-fA-FxXoObB._n]/.test(src[i])) i++;
      push("NUM");
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdentChar(src[j])) j++;
      const word = src.slice(i, j);
      push(KEYWORDS.has(word) ? word : "IDENT");
      i = j;
      continue;
    }
    push(c);
    i++;
  }
  return { tokens, lines };
}

function shingleHash(tokens, start, width) {
  let h = "";
  // Local join is fine — width is fixed and small; hashing the slice directly.
  h = createHash("sha1").update(tokens.slice(start, start + width).join("")).digest("hex");
  return h;
}

function walk(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const e of entries) {
    if (e === "node_modules" || e === "dist" || e.startsWith(".")) continue;
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(e) && !/\.d\.ts$/.test(e) && !/\.generated\.ts$/.test(e)) out.push(p);
  }
  return out;
}

function scanRoots(baseDir) {
  const files = [];
  for (const group of ["packages", "apps"]) {
    const groupDir = join(baseDir, group);
    if (!existsSync(groupDir)) continue;
    for (const pkg of readdirSync(groupDir)) {
      const src = join(groupDir, pkg, "src");
      if (existsSync(src) && statSync(src).isDirectory()) walk(src, files);
    }
  }
  return files;
}

/** Scan files under root and return clone evidence: map of
 * fingerprint → occurrences across distinct files. */
function detectClones(files, baseDir, width = SHINGLE_TOKENS) {
  const index = new Map(); // hash → [{file, pos, line}]
  for (const file of files) {
    const rel = relative(baseDir, file);
    let src;
    try { src = readFileSync(file, "utf-8"); } catch { continue; }
    const { tokens, lines } = tokenize(stripImportLines(src));
    for (let start = 0; start + width <= tokens.length; start++) {
      const h = shingleHash(tokens, start, width);
      let arr = index.get(h);
      if (!arr) { arr = []; index.set(h, arr); }
      arr.push({ file: rel, pos: start, line: lines[start] });
    }
  }
  // Clone evidence: shingles occurring in ≥2 DISTINCT files. Same-file repeats
  // are intra-file duplication — a different repair (local extraction), not
  // what this gate polices.
  const clones = new Map(); // fingerprint → {files, lines, width}
  for (const [h, occ] of index) {
    const distinctFiles = [...new Set(occ.map((o) => o.file))];
    if (distinctFiles.length < 2) continue;
    const perFile = new Map();
    for (const o of occ) {
      if (!perFile.has(o.file)) perFile.set(o.file, []);
      perFile.get(o.file).push(o.line);
    }
    clones.set(h, {
      files: [...perFile.keys()].sort(),
      lines: Object.fromEntries([...perFile.entries()].map(([f, ls]) => [f, Math.min(...ls)])),
    });
  }
  return clones;
}

function fingerprintOf(h, entry) {
  // Content-only fingerprint: file paths are deliberately absent so moving a
  // file (package migrations, renames) never invalidates the baseline — the
  // clone content is what is pinned, not its location. Loose-early semantics:
  // extending an already-baselined clone to a third file is not caught yet;
  // tightening that is part of the 先宽后紧 path, not the repair standard.
  return h.slice(0, 16);
}

function runScan(baseDir) {
  const files = scanRoots(baseDir);
  const clones = detectClones(files, baseDir);
  const fps = new Map();
  for (const [h, entry] of clones) {
    fps.set(fingerprintOf(h, entry), entry);
  }
  return { fileCount: files.length, fingerprints: fps };
}

// ---- fixture self-test: the gate must detect a planted cross-file clone and
// must not fire on disjoint files. A gate that cannot catch its fixture cannot
// be trusted to catch the real thing.
function selfTest() {
  const fix = mkdtempSync(join(tmpdir(), "clonegate-"));
  try {
    mkdirSync(join(fix, "packages", "a", "src"), { recursive: true });
    mkdirSync(join(fix, "packages", "b", "src"), { recursive: true });
    const body = Array.from({ length: 20 }, (_, i) =>
      `const v${i} = compute${i}(alpha, beta); if (v${i} > threshold) { accumulate(v${i}, store); }`,
    ).join("\n");
    writeFileSync(join(fix, "packages", "a", "src", "one.ts"), `export function alpha() {\n${body}\n}\n`);
    writeFileSync(join(fix, "packages", "b", "src", "two.ts"), `export function beta() {\n${body}\n}\n`);
    writeFileSync(join(fix, "packages", "b", "src", "three.ts"), `export const disjoint = 1;\n`);
    const r = runScan(fix);
    if (r.fingerprints.size === 0) throw new Error("fixture clone NOT detected — gate is blind");
    const files = [...r.fingerprints.values()][0].files.join(",");
    if (!files.includes("one.ts") || !files.includes("two.ts")) {
      throw new Error(`fixture clone attributed to wrong files: ${files}`);
    }
  } finally {
    rmSync(fix, { recursive: true, force: true });
  }
}

selfTest();

const UPDATE = process.argv.includes("--update");
const REPORT = process.argv.includes("--report");
const { fileCount, fingerprints } = runScan(root);

// --report: mine burn-down candidates — aggregate baselined shingles into
// file-pair clusters so repair work attacks the biggest duplication masses
// first instead of shaving noise. A pair with N shared shingles is N units
// of the same work item: extract-or-unify once, burn N.
if (REPORT) {
  const pairs = new Map(); // "fileA ⇄ fileB" → {count, lineA, lineB}
  for (const entry of fingerprints.values()) {
    const files = entry.files;
    for (let i = 0; i < files.length; i++) {
      for (let j = i + 1; j < files.length; j++) {
        const key = `${files[i]} ⇄ ${files[j]}`;
        const cur = pairs.get(key) ?? { count: 0, lineA: entry.lines[files[i]], lineB: entry.lines[files[j]] };
        cur.count++;
        pairs.set(key, cur);
      }
    }
  }
  const ranked = [...pairs.entries()].sort((a, b) => b[1].count - a[1].count);
  console.log(`clone pair clusters (top 25 of ${ranked.length}):`);
  for (const [key, v] of ranked.slice(0, 25)) {
    console.log(`  ${String(v.count).padStart(4)}  ${key}  (lines ${v.lineA}/${v.lineB})`);
  }
  process.exit(0);
}

let baseline = { fingerprints: [] };
if (existsSync(BASELINE)) {
  baseline = JSON.parse(readFileSync(BASELINE, "utf-8"));
}
const known = new Set(baseline.fingerprints);
const current = new Set(fingerprints.keys());
const fresh = [...current].filter((f) => !known.has(f));
const cleared = [...known].filter((f) => !current.has(f));

if (UPDATE) {
  writeFileSync(BASELINE, JSON.stringify({
    fingerprints: [...current].sort(),
    fileCount,
    updatedAt: new Date().toISOString(),
  }, null, 2) + "\n");
  console.log(`clones baseline updated: ${current.size} fingerprints across ${fileCount} files`);
  process.exit(0);
}

if (fresh.length > 0) {
  console.error(`clone ratchet: ${fresh.length} NEW cross-file clone shingle(s) not in baseline:`);
  const shown = fresh.slice(0, 10);
  for (const f of shown) {
    const entry = fingerprints.get(f);
    const where = entry.files.map((file) => `${file}:${entry.lines[file]}`).join(" ⇄ ");
    console.error(`  ${where}`);
  }
  if (fresh.length > shown.length) console.error(`  … and ${fresh.length - shown.length} more`);
  console.error(`Extract the shared logic or make a conscious act: node scripts/check-clones.mjs --update`);
  process.exit(1);
}
console.log(
  `clone gate: clean (${current.size} baselined shingles, ${fileCount} files` +
  (cleared.length ? `, ${cleared.length} clone(s) burned down since baseline — rerun --update to bank progress` : "") +
  ")",
);
