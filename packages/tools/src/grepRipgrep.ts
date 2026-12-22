// ripgrep line-oriented output parsing. `--column` hit lines carry the first
// match's byte column so long-line previews can center on the match; context
// lines carry no column even in `--column` output.

import { spawn } from "node:child_process";
import { expandBraces, rgDefaultDirExcludeArgs, rgRuntimeExcludeArgs, rgVcsExcludeArgs } from "./_shared.js";
import { isAbsolute, relative, sep } from "node:path";
import { toPosixPath } from "@codepilot/paths/posixPath.js";
import type { GrepHit, GrepOutputMode } from "./grep.js";
import { MAX_GREP_LINE_CHARS } from "./grepWindow.js";
import { windowGrepLine, clampGrepLine, byteColumnToCharIndex } from "./grepWindow.js";

/** Parse ripgrep `--context` output into {@link GrepHit}s relative to `base`.
 * Match lines are `path:line:text`; context lines are `path-line-text`; `--`
 * separates hit groups. Each match + its surrounding context collapses into one
 * hit, mirroring the walker (context lines are already supplied by rg). */
export function parseRipgrep(out: string, base: string, ctxLines: number, cap: number): GrepHit[] {
  const hits: GrepHit[] = [];
  if (out.length === 0) return hits;
  let entries: { file: string; line: number; raw: string; isMatch: boolean }[] = [];
  for (const rawLine of out.split("\n")) {
    if (rawLine === "") continue;
    if (rawLine === "--") {
      finalizeGroup(entries, hits, base, ctxLines);
      entries = [];
      if (hits.length >= cap) break;
      continue;
    }
    const parsed = parseRgLine(rawLine);
    if (parsed) entries.push(parsed);
  }
  if (hits.length < cap) finalizeGroup(entries, hits, base, ctxLines);
  return hits.slice(0, cap);
}

/** One rg output line: `path:line:col:text` (match) or `path-line-col-text`
 * (context) in `--column` output. */
function parseRgLine(
  line: string,
): { file: string; line: number; raw: string; isMatch: boolean } | null {
  const mMatch = /^(.*?):(\d+):(\d+):(.*)$/.exec(line);
  // Context lines carry no column even in `--column` output — only match
  // lines do.
  const mCtx = /^(.*?)-(\d+)-(.*)$/.exec(line);
  if (mMatch) {
    return {
      file: mMatch[1]!,
      line: Number(mMatch[2]!) - 1,
      raw: windowGrepLine(mMatch[4]!, byteColumnToCharIndex(mMatch[4]!, Number(mMatch[3]!))),
      isMatch: true,
    };
  }
  if (mCtx) {
    return {
      file: mCtx[1]!,
      line: Number(mCtx[2]!) - 1,
      raw: clampGrepLine(mCtx[3]!),
      isMatch: false,
    };
  }
  return null;
}

/** Turn a group of rg lines into GrepHit(s). rg merges overlapping context
 * windows, so one `--`-delimited group can hold several matches; each match
 * becomes its own hit carrying `ctxLines` of context, and a match already
 * inside the previous hit's window is skipped — the walker's exact behaviour. */
function finalizeGroup(
  entries: { file: string; line: number; raw: string; isMatch: boolean }[],
  hits: GrepHit[],
  base: string,
  ctxLines: number,
): void {
  let windowEnd = -1;
  let windowFile = "";
  for (const m of entries) {
    if (!m.isMatch) continue;
    if (m.file === windowFile && m.line < windowEnd) continue;
    const lo = m.line - ctxLines;
    const hi = m.line + ctxLines;
    const text = entries
      .filter((e) => e.file === m.file && e.line >= lo && e.line <= hi)
      .map((e) => e.raw)
      .join("\n");
    hits.push({ file: relativeToBase(m.file, base), line: m.line, text });
    windowFile = m.file;
    windowEnd = hi + 1;
  }
}

/** rg may print absolute or base-relative paths; normalize to base-relative. */
export function relativeToBase(file: string, base: string): string {
  // Target "." output (`./x` posix, `.\x` windows) is already base-relative.
  // Never resolve it through `relative()` — that anchors at the process cwd,
  // and cross-drive resolution fabricates absolute paths to files that were
  // never searched.
  // A leading "/" is absolute on every platform rg runs on; win32 isAbsolute
  // alone misses it (drive-relative root), and rg never emits drive-relative
  // paths in practice.
  if (!isAbsolute(file) && !file.startsWith("/") && !file.startsWith("\\")) {
    const posix = toPosixPath(file);
    return posix.startsWith("./") ? posix.slice(2) : posix;
  }
  if (file.startsWith(base + sep) || file.startsWith(base + "/")) {
    return toPosixPath(file.slice(base.length + 1));
  }
  const r = relative(base, file);
  // Cross-drive `relative` yields an absolute path — that is not base-relative
  // either, so fall back to the echoed path rather than pretend it is relative.
  const out = r && !r.startsWith("..") && !isAbsolute(r) ? r : file;
  return toPosixPath(out);
}

// Process side of the backend: binary resolution + spawned search.


const RG_TIMEOUT_MS = 30_000;
let cachedRgBinary: string | null | undefined;

export async function resolveRgBinary(): Promise<string | null> {
  if (cachedRgBinary !== undefined) return cachedRgBinary;
  try {
    const mod = await import("@vscode/ripgrep");
    const p = typeof mod.rgPath === "string" ? mod.rgPath : null;
    if (p) {
      cachedRgBinary = p;
      return p;
    }
  } catch {
    // optional / wrong-platform package — fall through to PATH
  }
  cachedRgBinary = "rg";
  return cachedRgBinary;
}

/** Reset the cached binary path (tests). */
export function resetRgBinaryCache(): void {
  cachedRgBinary = undefined;
}

function isInvalidRgPattern(stderr: string): boolean {
  return /regex|regular expression|syntax error|parse error|invalid/i.test(stderr);
}

type RipgrepOutcome =
  | { hits: GrepHit[]; files?: string[]; counts?: { file: string; count: number }[] }
  | { error: string }
  | null;

type RipgrepOpts = {
  cwd: string;
  target: string;
  pattern: string;
  include: string | undefined;
  ctxLines: number;
  cap: number;
  mode: GrepOutputMode;
  caseSensitive: boolean;
  literal: boolean;
  includeIgnored?: boolean;
  type?: string;
  signal?: AbortSignal;
};

/**
 * Search with ripgrep. Returns `{ hits }` / `{ files }` / `{ counts }` depending
 * on mode, `{ error }` for a bad pattern, or `null` when rg is unavailable.
 */
export async function runRipgrep(opts: RipgrepOpts): Promise<RipgrepOutcome> {
  const { cwd, target, pattern, include, ctxLines, cap, mode, caseSensitive, literal, type } = opts;
  const bin = await resolveRgBinary();
  if (!bin) return null;

  // Do NOT pass `--max-count` for content mode: in ripgrep that is a *per-file*
  // cap, so N files × cap floods stdout before parseRipgrep slices to `cap`.
  // Instead stream until we have enough match lines, then kill the child.
  // `--no-config`: host RIPGREP_CONFIG_PATH / rg.conf can inject `--pre=<cmd>`
  // (arbitrary code). Always pass this.
  const args = [
    "--no-config",
    "--with-filename",
    "--no-heading",
    "--color=never",
    "--max-filesize",
    "2M",
  ];
  if (mode === "files_with_matches") {
    args.push("--files-with-matches");
  } else if (mode === "count") {
    args.push("--count");
  } else {
    args.push("--line-number");
    // First-match byte column per hit line, used to center the preview window
    // on the match instead of the line head. Full lines stream (no column
    // clamp): a window cut at the client keeps the match visible even when it
    // sits deep inside a minified line.
    args.push("--column");
    if (ctxLines > 0) args.push("--context", String(ctxLines));
  }
  if (!caseSensitive) args.push("--ignore-case");
  if (literal) args.push("--fixed-strings");
  if (type) args.push("--type", type);
  // Always search hidden (non-ignored) paths like `.github/`. `includeIgnored`
  // still adds `--no-ignore` for gitignored / hard-ignored trees.
  args.push("--hidden");
  if (opts.includeIgnored) args.push("--no-ignore");
  // Always exclude VCS metadata and CodePilot runtime dirs. Critical with
  // `--hidden` / `--no-ignore`. When not includeIgnored, also exclude the same
  // heavy basenames the JS walker skips so both backends see one tree.
  args.push(...rgVcsExcludeArgs(), ...rgRuntimeExcludeArgs());
  if (!opts.includeIgnored) args.push(...rgDefaultDirExcludeArgs());
  for (const g of include ? expandBraces(include) : []) args.push("--glob", g);
  // Pattern and path behind `--` so a leading-dash value cannot be a flag.
  args.push("--regexp", pattern, "--", target);

  return new Promise<RipgrepOutcome>((resolveHits) => {
    let child;
    try {
      child = spawn(bin, args, { cwd });
    } catch {
      resolveHits(null);
      return;
    }
    let settled = false;
    const finish = (v: RipgrepOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      resolveHits(v);
    };
    const killChild = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 3_000);
    };
    const onAbort = (): void => {
      killChild();
      finish({ error: "grep aborted" });
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        killChild();
        finish({ error: "grep aborted" });
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      killChild();
      finish({
        error: `grep timed out after ${RG_TIMEOUT_MS}ms (pattern=${JSON.stringify(pattern)})`,
      });
    }, RG_TIMEOUT_MS);

    let out = "";
    let stderr = "";
    let bytes = 0;
    const SOFT_CAP = 8 * 1024 * 1024;
    // Content-mode budget ≈ global cap × clamped line × context window, so we
    // stop rg once we have enough for parseRipgrep to fill `cap` hits.
    const contentBudget =
      mode === "content"
        ? Math.min(
            SOFT_CAP,
            cap * (MAX_GREP_LINE_CHARS + 96) * (ctxLines * 2 + 1) + 8192,
          )
        : SOFT_CAP;
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (b: string) => {
      bytes += b.length;
      out += b;
      if (bytes > contentBudget) child.kill();
    });
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (b: string) => (stderr += b));
    child.on("error", () => finish(null)); // binary missing / not executable
    child.on("close", (code) => {
      // rg exits 1 for "no matches" (not an error); >1 is a real failure.
      if (code !== null && code > 1) {
        const detail = stderr.trim();
        if (detail && isInvalidRgPattern(detail)) {
          finish({
            error:
              `invalid pattern: ${detail}\n` +
              `grep uses ripgrep (Rust regex) syntax. Leading \`(?i)\` is fine for case-insensitive ` +
              `search; or set \`caseSensitive: false\`. Received: ${JSON.stringify(pattern)}`,
          });
          return;
        }
        // Launch/IO failure → walker fallback when possible.
        finish(null);
        return;
      }
      if (mode === "files_with_matches") {
        const files = out
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .map((f) => relativeToBase(f, cwd))
          .slice(0, cap);
        finish({ hits: [], files });
        return;
      }
      if (mode === "count") {
        const counts: { file: string; count: number }[] = [];
        for (const line of out.split("\n")) {
          if (!line.trim()) continue;
          const m = /^(.*):(\d+)\s*$/.exec(line);
          if (!m) continue;
          const n = Number(m[2]);
          if (n <= 0) continue;
          counts.push({ file: relativeToBase(m[1]!, cwd), count: n });
          if (counts.length >= cap) break;
        }
        finish({ hits: [], counts });
        return;
      }
      finish({ hits: parseRipgrep(out, cwd, ctxLines, cap) });
    });
  });
}
