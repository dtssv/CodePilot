// Task delivery roots: where intentional project deliverables should land.
// Distinct from sandbox writable roots — expanding the sandbox does NOT change
// the delivery root. Defaults to the session cwd; path-like tokens in user text
// can propose candidates (never silently widen the OS jail).

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, parse, resolve, sep } from "node:path";

// Absolute / ~/ paths. Allow a colon before the path so Chinese prompts like
// `目录在:/Users/…/testnn` (no space after `:`) still count — otherwise the
// session keeps delivery_roots=cwd and every write to the named dir re-asks
// "Allow this folder". Reject `://` so `https://…` is not treated as a path.
const ABS_OR_HOME = /(?:^|[\s"'`(@：]|:(?=\/[^/]))((?:~\/|\/|[A-Za-z]:[\\/])[^\s"'`()<>|,;]+)/g;
/** Relative paths with at least one slash (src/foo.ts, web/test/, ../pkg). */
const REL_PATH = /(?:^|[\s"'`(@])((?:\.\.?\/|(?:[\w.-]+\/)+)[\w./\\-]+)/g;
/** Quoted/backticked paths may contain spaces; capture the whole literal. */
const QUOTED_PATH = /(?:^|[\s(：:=])(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`)/g;

/** File extensions we accept as path tokens even when the file does not exist yet. */
const KNOWN_FILE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".mdx",
  ".css",
  ".scss",
  ".html",
  ".htm",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".sql",
  ".proto",
  ".vue",
  ".svelte",
  ".txt",
  ".csv",
  ".env",
  ".lock",
  ".gradle",
  ".swift",
]);

/** Slash-joined prose that looks like a path but is a design/mode name. */
const PROSE_FIRST_SEGMENTS = new Set([
  "plan",
  "agent",
  "skill",
  "skills",
  "hook",
  "hooks",
  "claim",
  "settle",
  "attempt",
  "config",
  "mcp",
  "plugins",
  "seatbelt",
  "bwrap",
  "landlock",
  "cc",
  "codex",
  "opencode",
  "claude",
  "cursor",
]);

/** Normalize for membership tests (no trailing slash except drive roots). */
export function normalizeRoot(p: string): string {
  let n = resolve(p);
  const root = parse(n).root;
  while (n.length > root.length && (n.endsWith("/") || n.endsWith("\\"))) {
    n = n.slice(0, -1);
  }
  return n;
}

function looksLikeUrl(s: string): boolean {
  return /^https?:\/\//i.test(s) || s.startsWith("//");
}

function stripTrailingPunct(s: string): string {
  return s.replace(/[.,;:!?）)」】\]]+$/g, "");
}

function pathSegments(abs: string): string[] {
  return abs.split(/[/\\]+/).filter((s) => s.length > 0 && s !== "~");
}

/** True when `abs` and `cwd` share a user home prefix (`/Users/x` / `/home/x`). */
function sameUserTree(abs: string, cwd: string): boolean {
  const a = pathSegments(abs);
  const c = pathSegments(cwd);
  if (a.length < 2 || c.length < 2) return false;
  const top = a[0]!.toLowerCase();
  if (top === "users" || top === "home") {
    return a[0]!.toLowerCase() === c[0]!.toLowerCase() && a[1] === c[1];
  }
  // Windows: `C:\Users\x\…`
  if (process.platform === "win32" && /^[a-z]:$/i.test(a[0]!) && a.length >= 3) {
    return a[0]!.toLowerCase() === c[0]!.toLowerCase() && a[1]!.toLowerCase() === "users" && c[1]!.toLowerCase() === "users" && a[2] === c[2];
  }
  return false;
}

/**
 * True when an absolute/home path token is plausible enough to treat as a
 * delivery-root candidate. Rejects single-segment names (`/plan`), prose
 * slash-joins (`/attempt/claim`), and absolute paths that are neither under
 * the same user tree as cwd / home nor already on disk.
 */
function isPlausibleAbsoluteDeliveryPath(abs: string, cwd: string): boolean {
  const n = normalizeRoot(abs);
  const segs = pathSegments(n);
  if (segs.length < 2) return false;
  const first = segs[0]!.toLowerCase();
  // Drive letter on Windows is not a prose segment.
  if (!(process.platform === "win32" && /^[a-z]:$/i.test(segs[0]!))) {
    if (PROSE_FIRST_SEGMENTS.has(first)) return false;
    // Also reject when ANY slash-join looks like prose (…/attempt/claim).
    if (segs.some((s) => PROSE_FIRST_SEGMENTS.has(s.toLowerCase()))) {
      // Allow if the path exists on disk (user really has such a folder).
      if (!existsSync(n)) return false;
    }
  }
  const home = normalizeRoot(homedir());
  const cwdN = normalizeRoot(cwd);
  const cwdParent = dirname(cwdN);
  if (n === home || n.startsWith(home + sep)) return true;
  if (n === cwdN || n.startsWith(cwdN + sep)) return true;
  if (n === cwdParent || n.startsWith(cwdParent + sep)) return true;
  // Same user tree: `/Users/me/web/testnn` when cwd is `/Users/me/workspace/app`.
  if (sameUserTree(n, cwdN)) return true;
  // Absolute paths elsewhere: only if they already exist (real dirs the user named).
  return existsSync(n);
}

/**
 * True when a relative path token is a real-enough candidate: exists on disk,
 * or ends with a known source/asset extension (may not exist yet).
 */
function isPlausibleRelativeDeliveryToken(token: string, cwd: string): boolean {
  const raw = stripTrailingPunct(token.trim());
  if (!raw || looksLikeUrl(raw) || isAbsolute(raw) || raw.startsWith("~/")) return false;
  const segs = raw.split(/[/\\]+/).filter(Boolean);
  if (segs.length === 0) return false;
  // `../x` is fine; bare prose joins like attempt/claim are not.
  const meaningful = segs.filter((s) => s !== "." && s !== "..");
  if (meaningful.length >= 1) {
    const head = meaningful[0]!.toLowerCase();
    if (PROSE_FIRST_SEGMENTS.has(head) && !existsSync(resolve(cwd, raw))) {
      return false;
    }
    if (meaningful.some((s) => PROSE_FIRST_SEGMENTS.has(s.toLowerCase())) && !existsSync(resolve(cwd, raw))) {
      return false;
    }
  }
  const abs = resolve(cwd, raw);
  if (existsSync(abs)) return true;
  const ext = extname(raw).toLowerCase();
  if (ext && KNOWN_FILE_EXTS.has(ext)) return true;
  // Directory-looking relative with trailing slash: require existence.
  if (/[/\\]$/.test(token.trim())) return existsSync(abs);
  // Extension-less relative (e.g. `src/components`): require existence.
  return existsSync(abs);
}

/**
 * Heuristic for cleaning polluted `sandbox.writablePaths` entries that were
 * promoted from prose slash-joins (attempt/claim, Seatbelt/bwrap, /plan, …).
 */
export function isLikelySpuriousWritablePath(p: string, cwd: string): boolean {
  const n = normalizeRoot(p);
  const cwdN = normalizeRoot(cwd);
  // The session cwd itself is never spurious.
  if (n === cwdN) return false;
  const segs = pathSegments(n);
  // Single-segment abs paths: only drop known mode/prose names (`/plan`).
  // Real mounts like `/data` / `/tmp` stay.
  if (segs.length < 2) {
    return PROSE_FIRST_SEGMENTS.has((segs[0] ?? "").toLowerCase());
  }
  // Only drop prose slash-joins that never existed on disk — the classic
  // false positive from extract→auto-grant (attempt/claim, Seatbelt/bwrap).
  // Do NOT drop merely-missing paths: operators legitimately pre-declare
  // writable roots that will be created on first write.
  if (segs.some((s) => PROSE_FIRST_SEGMENTS.has(s.toLowerCase())) && !existsSync(n)) {
    return true;
  }
  return false;
}

/** Drop spurious writable-path entries; keep genuine roots. */
export function filterSpuriousWritablePaths(paths: readonly string[], cwd: string): string[] {
  return paths.filter((p) => !isLikelySpuriousWritablePath(p, cwd));
}

/**
 * Turn a path token into a delivery *directory* root: files → dirname,
 * directories (no extension / trailing slash) → themselves.
 */
export function rootFromPathToken(token: string, cwd: string): string | null {
  let raw = stripTrailingPunct(token.trim());
  if (!raw || looksLikeUrl(raw)) return null;
  if (raw.startsWith("~/")) raw = resolve(homedir(), raw.slice(2));
  else if (!isAbsolute(raw)) raw = resolve(cwd, raw);
  else raw = resolve(raw);

  const trailingSep = /[/\\]$/.test(token.trim());
  const ext = extname(raw);
  // Treat extension-less paths and trailing-slash tokens as directories.
  if (trailingSep || !ext) return normalizeRoot(raw);
  return normalizeRoot(dirname(raw));
}

/** Extract delivery directory roots mentioned in free-form user text. */
export function extractDeliveryRootsFromText(text: string, cwd: string): string[] {
  const found = new Set<string>();
  const addAbs = (token: string) => {
    let raw = stripTrailingPunct(token.trim());
    if (!raw || looksLikeUrl(raw)) return;
    if (raw.startsWith("~/")) raw = resolve(homedir(), raw.slice(2));
    else raw = resolve(raw);
    if (!isPlausibleAbsoluteDeliveryPath(raw, cwd)) return;
    const r = rootFromPathToken(token, cwd);
    if (r) found.add(r);
  };
  const addRel = (token: string) => {
    if (!isPlausibleRelativeDeliveryToken(token, cwd)) return;
    const r = rootFromPathToken(token, cwd);
    if (r) found.add(r);
  };

  ABS_OR_HOME.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ABS_OR_HOME.exec(text)) !== null) {
    addAbs(m[1]!);
  }
  REL_PATH.lastIndex = 0;
  while ((m = REL_PATH.exec(text)) !== null) {
    const tok = m[1]!;
    if (tok.startsWith("~/") || isAbsolute(tok)) addAbs(tok);
    else addRel(tok);
  }
  // Quoted/backticked literals that are clearly path-shaped (absolute/home,
  // drive-letter, or a relative path with a slash / leading ..). Plain prose
  // and URLs are rejected by the same plausibility checks below.
  QUOTED_PATH.lastIndex = 0;
  while ((m = QUOTED_PATH.exec(text)) !== null) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw || looksLikeUrl(raw)) continue;
    if (raw.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("/")) {
      addAbs(raw);
    } else if (raw.startsWith("./") || raw.startsWith("../") || raw.includes("/") || raw.includes("\\")) {
      addRel(raw);
    }
  }
  return [...found];
}

/** True when `target` resolves under any delivery root (or equals one). */
export function isUnderDeliveryRoots(target: string, roots: readonly string[], cwd: string): boolean {
  if (roots.length === 0) return true;
  const abs = normalizeRoot(isAbsolute(target) ? target : resolve(cwd, target));
  for (const root of roots) {
    const r = normalizeRoot(root);
    if (abs === r || abs.startsWith(`${r}/`) || abs.startsWith(`${r}\\`)) {
      return true;
    }
  }
  return false;
}

/** Merge new roots into an existing list (normalized, de-duped). */
export function mergeDeliveryRoots(existing: readonly string[], extras: readonly string[]): string[] {
  const out = new Set(existing.map(normalizeRoot));
  for (const e of extras) out.add(normalizeRoot(e));
  return [...out];
}
