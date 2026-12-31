// ripgrep line-oriented output parsing. `--column` hit lines carry the first
// match's byte column so long-line previews can center on the match; context
// lines carry no column even in `--column` output.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { toPosixPath } from "@codepilot/platform/posixPath.js";
import type { GrepHit, GrepOutputMode } from "./grep.js";
import { byteColumnToCharIndex, clampGrepLine, MAX_GREP_LINE_CHARS, windowGrepLine } from "./grepWindow.js";
import { ripgrepVfs } from "./ripgrepVfs.generated.js";
import { expandBraces, rgDefaultDirExcludeArgs, rgRuntimeExcludeArgs, rgVcsExcludeArgs } from "./shared.js";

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
function parseRgLine(line: string): { file: string; line: number; raw: string; isMatch: boolean } | null {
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
function finalizeGroup(entries: { file: string; line: number; raw: string; isMatch: boolean }[], hits: GrepHit[], base: string, ctxLines: number): void {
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
  if (file.startsWith(base + sep) || file.startsWith(`${base}/`)) {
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
const extractedRgDirs = new Set<string>();

/** SHA-256 of the `@vscode/ripgrep-*@1.18.0` binary shipped for each release target. */
export const RG_BINARY_SHA256: Record<string, string> = {
  "darwin-arm64": "6ef40346bf31fcce79d9614c7745c198542925a0c7d4911e1ffe794c53392ac1",
  "darwin-x64": "f999495980a5e6f1e7d26461ef5768b4013a62df610ed7d77a8b2de247a5b228",
  "linux-x64": "193906679498de4d939345b937fa24e0e69a03c244bd70c859f5e41232713f21",
  "linux-arm64": "e152ea689d6e8420357e592f0d8253b96476c164118ca3e6e13074fa1705ddda",
  "win32-x64": "f9dde63498b3193f098355dbec97af99dc4f6b8fa0df5ed04114a03012c042cb",
  "win32-arm64": "0015ba7dfb2d8b62c39332d64e50c6e85f75230125e10c50a950ed14995c79bf",
};

function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function secureChmod(path: string, mode: number): void {
  // Windows has no POSIX permission bits; chmod there maps to the read-only
  // attribute and would block cleanup of the extracted binary.
  if (process.platform === "win32") return;
  chmodSync(path, mode);
}

function verifyRgBinary(path: string, key = platformKey()): boolean {
  const expected = RG_BINARY_SHA256[key];
  if (!expected) return false;
  try {
    return sha256File(path) === expected;
  } catch {
    return false;
  }
}

export interface ExtractEmbeddedRgOptions {
  embeddedPath: string;
  /** Defaults to the canonical hash table entry for `platformKey`. */
  expectedSha256?: string | undefined;
  platformKey?: string | undefined;
  /** Override the temp parent directory (tests use a disposable root). */
  tempRoot?: string | undefined;
}

function cleanupExtractedDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
  extractedRgDirs.delete(dir);
}

/** Remove every temp directory created for an extracted embedded ripgrep. */
export function cleanupExtractedRgBinaries(): void {
  for (const dir of [...extractedRgDirs]) cleanupExtractedDir(dir);
}

/**
 * Verify an embedded ripgrep payload against the pinned SHA-256, then extract
 * it to a private temp directory (0700 dir, 0500 binary) and verify the written
 * bytes again. Returns null (and leaves no temp directory behind) on any
 * mismatch or I/O failure — the caller must fail closed rather than execute an
 * unverified binary.
 */
export function extractEmbeddedRgBinary(options: ExtractEmbeddedRgOptions): string | null {
  const key = options.platformKey ?? platformKey();
  const expected = options.expectedSha256 ?? RG_BINARY_SHA256[key];
  if (!expected) return null;
  let bytes: Buffer;
  try {
    bytes = readFileSync(options.embeddedPath);
  } catch {
    return null;
  }
  if (createHash("sha256").update(bytes).digest("hex") !== expected) return null;

  const binaryName = key.startsWith("win32-") ? "rg.exe" : "rg";
  const parent = options.tempRoot ?? tmpdir();
  let dir: string | undefined;
  try {
    mkdirSync(parent, { recursive: true });
    dir = mkdtempSync(join(parent, "codepilot-rg-"));
    secureChmod(dir, 0o700);
    const binary = join(dir, binaryName);
    writeFileSync(binary, bytes, process.platform === "win32" ? undefined : { mode: 0o500 });
    secureChmod(binary, 0o500);
    if (sha256File(binary) !== expected) {
      cleanupExtractedDir(dir);
      return null;
    }
    extractedRgDirs.add(dir);
    return binary;
  } catch {
    if (dir) cleanupExtractedDir(dir);
    return null;
  }
}

if (typeof process !== "undefined" && typeof process.once === "function") {
  process.once("exit", () => cleanupExtractedRgBinaries());
}

function unpackAsarExecutablePath(p: string): string {
  if (!p.includes(".asar")) return p;
  const unpacked = p.replace(/app\.asar(?=[\\/])/, "app.asar.unpacked");
  return unpacked !== p && existsSync(unpacked) ? unpacked : p;
}

function packagedRipgrepFallback(key: string): string | null {
  const resourcesPath = (process as { resourcesPath?: unknown }).resourcesPath;
  if (typeof resourcesPath !== "string" || resourcesPath.length === 0) return null;
  const binaryName = key.startsWith("win32-") ? "rg.exe" : "rg";
  // Electron's asar archive keeps the executable unpacked beside app.asar.
  const candidate = join(resourcesPath, "app.asar.unpacked", "node_modules", "@vscode", `ripgrep-${key}`, "bin", binaryName);
  return existsSync(candidate) ? candidate : null;
}

export async function resolveRgBinary(): Promise<string | null> {
  if (cachedRgBinary !== undefined) return cachedRgBinary;
  const key = platformKey();
  const embedded = Object.values(ripgrepVfs).filter((entry) => entry !== undefined);
  if (embedded.length > 0) {
    // Packaged binary: never fall back to a host @vscode/ripgrep install.
    // A missing/mismatched entry fails closed (grep/glob report unavailable).
    const entry = ripgrepVfs[key];
    const expected = RG_BINARY_SHA256[key];
    if (!entry || !expected || entry.sha256 !== expected) {
      cachedRgBinary = null;
      return null;
    }
    const extracted = extractEmbeddedRgBinary({
      embeddedPath: entry.path,
      expectedSha256: expected,
      platformKey: key,
    });
    cachedRgBinary = extracted;
    return extracted;
  }
  try {
    const mod = await import("@vscode/ripgrep");
    const p = typeof mod.rgPath === "string" ? unpackAsarExecutablePath(mod.rgPath) : null;
    if (p && existsSync(p) && verifyRgBinary(p, key)) {
      cachedRgBinary = p;
      return p;
    }
  } catch {
    /* source checkout without the platform package, or unreadable binary */
  }
  // Electron desktop packages: require.resolve may only expose the virtual
  // app.asar path while the executable itself lives in app.asar.unpacked.
  const fallback = packagedRipgrepFallback(key);
  if (fallback && verifyRgBinary(fallback, key)) {
    cachedRgBinary = fallback;
    return fallback;
  }
  cachedRgBinary = null;
  return null;
}

/** Reset the cached binary path and remove any extracted embedded copies (tests). */
export function resetRgBinaryCache(): void {
  cachedRgBinary = undefined;
  cleanupExtractedRgBinaries();
}

function isInvalidRgPattern(stderr: string): boolean {
  return /regex|regular expression|syntax error|parse error|invalid/i.test(stderr);
}

type RipgrepOutcome =
  | {
      hits: GrepHit[];
      files?: string[] | undefined;
      counts?: { file: string; count: number }[] | undefined;
    }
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
  includeIgnored?: boolean | undefined;
  type?: string | undefined;
  signal?: AbortSignal | undefined;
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
  const args = ["--no-config", "--with-filename", "--no-heading", "--color=never", "--max-filesize", "2M"];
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
    let child: import("node:child_process").ChildProcessWithoutNullStreams;
    try {
      child = spawn(bin, args, { cwd });
    } catch {
      resolveHits(null);
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const clearKillTimer = (): void => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };
    const finish = (v: RipgrepOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      clearKillTimer();
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      resolveHits(v);
    };
    const killChild = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = undefined;
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }, 3_000);
        killTimer.unref?.();
      }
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
    timer = setTimeout(() => {
      killChild();
      finish({
        error: `grep timed out after ${RG_TIMEOUT_MS}ms (pattern=${JSON.stringify(pattern)})`,
      });
    }, RG_TIMEOUT_MS);

    const outChunks: string[] = [];
    const errChunks: string[] = [];
    let bytes = 0;
    let stderrBytes = 0;
    const SOFT_CAP = 8 * 1024 * 1024;
    // Content-mode budget ≈ global cap × clamped line × context window, so we
    // stop rg once we have enough for parseRipgrep to fill `cap` hits.
    const contentBudget = mode === "content" ? Math.min(SOFT_CAP, cap * (MAX_GREP_LINE_CHARS + 96) * (ctxLines * 2 + 1) + 8192) : SOFT_CAP;
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (b: string) => {
      if (settled) return;
      bytes += b.length;
      outChunks.push(b);
      if (bytes > contentBudget) killChild();
    });
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (b: string) => {
      if (settled || stderrBytes > 64 * 1024) return;
      stderrBytes += b.length;
      errChunks.push(b);
    });
    child.on("error", () => finish(null)); // binary missing / not executable
    child.on("close", (code) => {
      // rg exits 1 for "no matches" (not an error); >1 is a real failure.
      if (code !== null && code > 1) {
        const detail = errChunks.join("").trim();
        if (detail && isInvalidRgPattern(detail)) {
          finish({
            error:
              `invalid pattern: ${detail}\n` +
              `grep uses ripgrep (Rust regex) syntax. Leading \`(?i)\` is fine for case-insensitive ` +
              `search; or set \`caseSensitive: false\`. Received: ${JSON.stringify(pattern)}`,
          });
          return;
        }
        // Launch/IO failure: caller fail-closes; there is no JS search fallback.
        finish(null);
        return;
      }
      const out = outChunks.join("");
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
