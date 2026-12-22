/**
 * Shared path-reference parsing — single source of truth for turning a string
 * from assistant text/tool results into an openable path + optional anchor.
 * Centralises the `path:line[:col]` anchor (grep's `file:line: snippet` form,
 * the model's `src/foo.ts:42` cite form) so clients no longer resolve the
 * whole string and get a non-existent path. Lives in the dependency-light
 * protocol surface so server + every client parse identically.
 */

export interface ParsedReference {
  /** The path with any `:line[:col]` anchor stripped. */
  path: string;
  /** 1-based line number parsed from the anchor, if present. */
  line?: number;
  /** 1-based column parsed from the anchor, if present. */
  column?: number;
  /** 1-based last line when the anchor is a list (`:4,19`) or range (`:4-19`). */
  endLine?: number;
}

// A trailing anchor. Accepted forms:
//   `:<line>`             single line
//   `:<line>:<col>`       line + column
//   `:<line>,<line>[,…]`  line list (`path.ts:4,19`)
//   `:<line>-<line>`      line range (`path.ts:4-19`)
// Anchored to end of string so it never eats a colon that is part of the path
// itself (e.g. a Windows drive letter `C:\…` or a `scheme:` prefix).
const LINE_ANCHOR_RE = /:(\d{1,9})(?::(\d{1,9})|([,-]\d{1,9}(?:[,-]\d{1,9})*))?$/;

/** Multi-number anchors are only stripped from an extension-bearing head. */
function hasExtension(s: string): boolean {
  return /\.[a-z0-9]{1,16}$/i.test(s);
}

/**
 * Split a reference string into its path and optional line/column anchor.
 * Never throws; a string with no anchor comes back as `{ path: trimmed }`.
 *
 * Only strips the anchor when what precedes it still looks like a path (has a
 * separator or a file extension), so a bare `3:14` or `localhost:8080` is left
 * untouched.
 */
export function parseReference(raw: string): ParsedReference {
  const s = raw.trim();
  const m = LINE_ANCHOR_RE.exec(s);
  if (!m) return { path: s };
  const candidate = s.slice(0, m.index);
  // Guard: only treat the suffix as a line anchor when the head is path-like.
  // Otherwise `8080` in `localhost:8080` or a lone `12:34` would be mis-split.
  if (!hasPathShape(candidate)) return { path: s };
  // A list/range must also carry an extension, so a real name that merely ends
  // in digits (`logs/report-2024`) is not read as `logs/report` + line 2024.
  if (m[3] !== undefined && !hasExtension(candidate)) return { path: s };
  const line = Number(m[1]);
  const column = m[2] !== undefined ? Number(m[2]) : undefined;
  const out: ParsedReference = { path: candidate };
  if (Number.isFinite(line) && line > 0) out.line = line;
  if (column !== undefined && Number.isFinite(column) && column > 0) out.column = column;
  if (m[3] !== undefined && out.line !== undefined) {
    const tail = /(\d{1,9})$/.exec(m[3]);
    const last = tail ? Number(tail[1]) : Number.NaN;
    if (Number.isFinite(last) && last > out.line) out.endLine = last;
  }
  return out;
}

/** Does `s` have a path separator or a file extension? (anchor-free check) */
function hasPathShape(s: string): boolean {
  if (!s) return false;
  if (s.includes("/") || s.includes("\\")) return true;
  return /\.[a-z0-9]{1,16}$/i.test(s);
}

/**
 * Heuristic: does this string (possibly carrying a `:line[:col]` anchor) look
 * like a workspace file path worth rendering as an openable link? Mirrors the
 * old web-only `looksLikeWorkspacePath`, but anchor-aware so grep's standard
 * `src/foo.ts:42` output is recognised.
 */
export function looksLikeWorkspacePath(raw: string): boolean {
  const s = raw.trim();
  if (!s || s.length > 260) return false;
  if (/\s/.test(s) || s.includes("\n") || s.includes("\0")) return false;
  if (/^(https?|mailto|data):/i.test(s)) return false;
  if (/^[a-z0-9+-]+:\/\//i.test(s)) return false;
  // Bare tool names / flags.
  if (/^-+/.test(s)) return false;
  // Judge path-shape on the anchor-stripped head so `src/foo.ts:42` counts.
  return hasPathShape(parseReference(s).path);
}

/**
 * Platform corrections for model/user-supplied path strings, applied before
 * OS resolution. Pure and injectable so tests drive every platform branch.
 *
 * Two translations, both semantic repairs rather than conveniences:
 *
 * - **MSYS/git-bash drive paths on Windows** — shell output on Windows shows
 *   `D:\workspace` as `/d/workspace`, and models copy that form back into
 *   prose. `path.win32.resolve` treats `/d/…` as a drive-relative rooted path
 *   and produces the garbage `D:\d\workspace\…`. Only the exact single-letter
 *   `/x/` or `/x` shape translates, so genuine posix paths (`/usr/bin`) and
 *   current-drive rooted paths (`/tmp/x`) pass through untouched.
 * - **`~` home expansion** — node's resolver treats `~` as a literal directory
 *   name; a model writing `~/notes.md` means the home directory.
 */
export function normalizeInputPath(
  raw: string,
  env: { platform: NodeJS.Platform; homedir: string },
): string {
  let s = raw;
  if (env.platform === "win32") {
    const msys = /^\/([a-zA-Z])(\/|$)/.exec(s);
    if (msys) {
      s = `${msys[1]!.toUpperCase()}:${s.slice(2).replace(/\//g, "\\")}`;
    }
  }
  if (s === "~") return env.homedir;
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return env.homedir.replace(/[/\\]+$/, "") + s.slice(1).replace(/\//g, env.platform === "win32" ? "\\" : "/");
  }
  return s;
}
