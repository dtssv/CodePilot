// grep: regex file-content search. Default backend is ripgrep (packaged
// `@vscode/ripgrep`, else `rg` on PATH), whose regex dialect is the de-facto
// standard. Config `grep.backend: "walker"` forces the dependency-free JS
// walker; `"rg"` / `"auto"` (default) try ripgrep first and fall back to the
// walker when the binary is missing or fails to launch.

import { z } from "zod";
import { walkFiles, walkCounts, walk, searchFile, emptyWalkerNotes, formatWalkerLimitFooter, compileLiteralPattern, matchWholeFile, countFile } from "./grepWalker.js";
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { windowGrepLine, clampGrepLine, MAX_GREP_LINE_CHARS } from "./grepWindow.js";
import { parseRipgrep, relativeToBase, resolveRgBinary, resetRgBinaryCache, runRipgrep } from "./grepRipgrep.js";
export { parseRipgrep } from "./grepRipgrep.js";
export { windowGrepLine, byteColumnToCharIndex } from "./grepWindow.js";
import type { ToolDef } from "@codepilot/toolkernel/types.js";
import {
  shouldSkipWalkDir,
  guardPath,
  rgDefaultDirExcludeArgs,
  rgRuntimeExcludeArgs,
  rgVcsExcludeArgs,
  stripLeadingDotSlash,
  sliceWithinCap,
  expandBraces,
} from "./_shared.js";

/** Walker recursion / file-size limits (visible in result footers when hit). */
const HEAD_CHARS = 6_000;


/** Wall-clock cap for a ripgrep child. */

const schema = z.object({
  pattern: z
    .string()
    .describe(
      "Regular expression (ripgrep / Rust regex syntax). Use a leading `(?i)` or " +
        "`caseSensitive: false` for case-insensitive search. Lookaround/backreferences " +
        "need a PCRE2-capable `rg` and are not guaranteed.",
    ),
  cwd: z.string().optional().describe("Directory to search in."),
  path: z.string().optional().describe("Directory or single file to search (alias of `cwd`)."),
  include: z
    .string()
    .optional()
    .describe("Glob to limit files (e.g. \"*.ts\", \"*.{ts,tsx}\", \"src/**/*.ts\"). A glob without `/` matches the file name at any depth."),
  maxResults: z
    .number()
    .int()
    .positive()
    .max(10_000)
    .optional()
    .describe("Max matches / files / count lines (default 200), depending on output_mode."),
  offset: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Skip this many matches before applying maxResults (pagination)."),
  type: z
    .string()
    .optional()
    .describe("Ripgrep `--type` filter (e.g. ts, py, rust). Prefer over crafting include globs."),
  context: z
    .number()
    .int()
    .nonnegative()
    .max(20)
    .optional()
    .describe("Lines of context around each match (content mode only; default 0)."),
  output_mode: z
    .enum(["content", "files_with_matches", "count"])
    .optional()
    .describe(
      "`content` (default): `file:line: snippet`. `files_with_matches`: unique paths. " +
        "`count`: `file:N` match counts.",
    ),
  caseSensitive: z
    .boolean()
    .optional()
    .describe("Case-sensitive search (default true). false → ripgrep `--ignore-case`."),
  literal: z
    .boolean()
    .optional()
    .describe("Treat pattern as a fixed string (ripgrep `--fixed-strings`), not a regex."),
  includeIgnored: z
    .boolean()
    .optional()
    .describe(
      "Also search gitignored / hidden / hard-ignored dirs (node_modules, dist, …). Default false.",
    ),
});

export interface GrepHit {
  file: string;
  line: number;
  text: string;
}

const outputSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("content"),
    matches: z.array(z.object({ file: z.string(), line: z.number(), text: z.string() })),
    truncated: z.boolean(),
  }),
  z.object({
    mode: z.literal("files_with_matches"),
    files: z.array(z.string()),
    truncated: z.boolean(),
  }),
  z.object({
    mode: z.literal("count"),
    counts: z.array(z.object({ file: z.string(), count: z.number() })),
    truncated: z.boolean(),
  }),
]);

export type GrepOutputMode = "content" | "files_with_matches" | "count";

export const grepTool: ToolDef<typeof schema> = {
  name: "grep",
  exposure: "direct",
  description:
    "Search file contents with ripgrep (`file:line: snippet` by default). Prefer over " +
    "shell `grep`/`rg` and over reading whole files. `output_mode`: content | files_with_matches | count. " +
    "Optional `include` glob; `context` (content only, default 0); `literal` / `caseSensitive: false`. " +
    "Parallelise independent greps/reads in one turn. Use `glob` for names only.",
  inputSchema: schema,
  outputSchema,
  permission: "read",
  spillThreshold: HEAD_CHARS,
  async execute(input, ctx) {
    const target = input.path ?? input.cwd ?? ".";
    const guard = await guardPath(ctx, target, "read");
    if (guard) return guard;
    const base = resolve(ctx.cwd, target);
    const max = input.maxResults ?? 200;
    const offset = input.offset ?? 0;
    const mode: GrepOutputMode = input.output_mode ?? "content";
    const ctxLines = mode === "content" ? (input.context ?? 0) : 0;
    const includeRaw = input.include ? stripLeadingDotSlash(input.include) : input.include;
    // A malformed glob must surface as a parameter-naming error result, not an
    // uncaught regex SyntaxError escaping the tool call.
    let include: ((rel: string) => boolean) | null = null;
    if (includeRaw) {
      try {
        include = compileInclude(includeRaw);
      } catch (err) {
        return {
          content: `malformed include glob "${includeRaw}": ${err instanceof Error ? err.message : String(err)} — fix the include parameter`,
          isError: true,
        };
      }
    }
    const caseSensitive = input.caseSensitive !== false;
    const literal = input.literal === true;
    const includeIgnored = input.includeIgnored === true;
    const fileType = input.type?.trim() || undefined;
    // Fetch offset+max (+1) so truncation is only reported when more exist
    // (same sentinel pattern as glob.ts — exact page fill must not false-positive).
    const fetchCap = max + offset + 1;
    const hits: GrepHit[] = [];
    const fileHits: string[] = [];
    const counts: { file: string; count: number }[] = [];
    const walkNotes = emptyWalkerNotes();
    const baseStat = await stat(base).catch(() => null);
    if (!baseStat) return { content: `path not found: ${target}`, isError: true };

    // Default `rg`/`auto`: packaged or PATH ripgrep first (model-facing dialect).
    // `walker` skips that path. Missing/broken binary → JS walker fallback.
    const backend = ctx.config?.grep?.backend ?? "rg";
    const wantRg = backend === "rg" || backend === "auto";
    let usedRg = false;
    if (wantRg) {
      const cwd = baseStat.isDirectory() ? base : dirname(base);
      const rgTarget = baseStat.isDirectory() ? "." : base;
      const rg = await runRipgrep({
        cwd,
        target: rgTarget,
        pattern: input.pattern,
        include: includeRaw,
        ctxLines,
        cap: fetchCap,
        mode,
        caseSensitive,
        literal,
        includeIgnored,
        type: fileType,
        signal: ctx.signal,
      });
      if (rg && "error" in rg) {
        return { content: rg.error, isError: true };
      }
      if (rg && "hits" in rg) {
        usedRg = true;
        for (const h of rg.hits) hits.push(h);
        for (const f of rg.files ?? []) fileHits.push(f);
        for (const c of rg.counts ?? []) counts.push(c);
      }
    }
    if (!usedRg) {
      let pattern = input.pattern;
      if (!caseSensitive && !/^\(\?[a-z]*i/i.test(pattern)) {
        pattern = `(?i)${pattern}`;
      }
      const compiled = literal
        ? compileLiteralPattern(pattern, caseSensitive)
        : compileGrepPattern(pattern);
      if ("error" in compiled) {
        return { content: compiled.error, isError: true };
      }
      const { re } = compiled;
      const relBase = relative(ctx.cwd, base) || base;
      if (mode === "files_with_matches") {
        if (baseStat.isFile()) {
          await matchWholeFile(base, relBase, re, include, fileHits, fetchCap, walkNotes);
        } else {
          await walkFiles(base, base, re, include, fileHits, fetchCap, 0, includeIgnored, walkNotes);
        }
      } else if (mode === "count") {
        if (baseStat.isFile()) {
          await countFile(base, relBase, re, include, counts, fetchCap, walkNotes);
        } else {
          await walkCounts(base, base, re, include, counts, fetchCap, 0, includeIgnored, walkNotes);
        }
      } else if (baseStat.isFile()) {
        await searchFile(base, relBase, re, ctxLines, hits, fetchCap, walkNotes);
      } else {
        await walk(base, base, re, include, ctxLines, hits, fetchCap, 0, includeIgnored, walkNotes);
      }
    }
    // Apply pagination offset, then report truncation only when the +1 sentinel filled.
    if (offset > 0) {
      hits.splice(0, offset);
      fileHits.splice(0, offset);
      counts.splice(0, offset);
    }
    const truncated =
      mode === "files_with_matches"
        ? fileHits.length > max
        : mode === "count"
          ? counts.length > max
          : hits.length > max;
    if (hits.length > max) hits.length = max;
    if (fileHits.length > max) fileHits.length = max;
    if (counts.length > max) counts.length = max;

    const limitFooter = !usedRg ? formatWalkerLimitFooter(walkNotes) : null;
    const pageBits: string[] = [];
    if (truncated) {
      pageBits.push(`truncated at ${max}; pass offset=${offset + max} for more`);
    }
    if (offset > 0) pageBits.push(`appliedOffset=${offset}`);
    if (fileType) pageBits.push(`type=${fileType}`);
    const pageNote = pageBits.length > 0 ? `[${pageBits.join("; ")}]\n` : "";
    const withFooter = (body: string): string => {
      const headed = pageNote ? pageNote + body : body;
      return limitFooter ? `${headed}\n${limitFooter}` : headed;
    };

    if (mode === "files_with_matches") {
      if (fileHits.length === 0) {
        return {
          content: withFooter("(no matches)"),
          structuredContent: { mode, files: [], truncated: false },
        };
      }
      const spilled = await spillIfLarge(fileHits.join("\n"), fileHits.length, input.pattern, ctx);
      return {
        ...spilled,
        content: withFooter(spilled.content),
        structuredContent: { mode, files: fileHits, truncated },
      };
    }
    if (mode === "count") {
      if (counts.length === 0) {
        return {
          content: withFooter("(no matches)"),
          structuredContent: { mode, counts: [], truncated: false },
        };
      }
      const full = counts.map((c) => `${c.file}:${c.count}`).join("\n");
      const spilled = await spillIfLarge(full, counts.length, input.pattern, ctx);
      return {
        ...spilled,
        content: withFooter(spilled.content),
        structuredContent: { mode, counts, truncated },
      };
    }
    if (hits.length === 0) {
      return {
        content: withFooter("(no matches)"),
        structuredContent: { mode, matches: [], truncated: false },
      };
    }
    const full = hits.map((h) => `${h.file}:${h.line + 1}: ${h.text}`).join("\n");
    const spilled = await spillIfLarge(full, hits.length, input.pattern, ctx);
    return {
      ...spilled,
      content: withFooter(spilled.content),
      structuredContent: {
        mode,
        matches: hits.map((h) => ({ file: h.file, line: h.line + 1, text: h.text })),
        truncated,
      },
    };
  },
};
async function spillIfLarge(
  full: string,
  n: number,
  pattern: string,
  ctx: { artifact: (text: string, label: string) => Promise<string> },
) {
  // Spill only when the body exceeds the inline head window so `omitted` stays
  // non-negative (a lower shared artifact threshold used to trigger early).
  const threshold = grepTool.spillThreshold ?? HEAD_CHARS;
  if (full.length > threshold) {
    const artifactRef = await ctx.artifact(full, `grep:${pattern.slice(0, 60)}`);
    const headLen = Math.min(HEAD_CHARS, threshold);
    const omitted = full.length - headLen;
    const head = sliceWithinCap(full, headLen);
    return {
      content:
        `${n} matches (${full.length.toLocaleString()} chars; showing the first ${headLen.toLocaleString()}).\n` +
        `${head}\n\n[... ${omitted.toLocaleString()} chars omitted; full match list in artifact ${artifactRef} — ` +
        `narrow the \`pattern\`/\`include\` or use read_artifact for the rest. Do NOT re-run the same grep ...]`,
      artifactRef,
    };
  }
  return { content: full };
}





/**
 * Compile a grep pattern for the **walker fallback** (JavaScript `RegExp`).
 *
 * Primary search uses ripgrep and accepts `(?i)` natively. When falling back
 * to the walker, peel a single leading `(?flags)` group into JS constructor
 * flags — otherwise `new RegExp("(?i)x")` throws "Invalid group".
 */
export function compileGrepPattern(
  pattern: string,
): { re: RegExp; forRipgrep: string } | { error: string } {
  let body = pattern;
  let flags = "";
  // Only a leading group — mid-pattern `(?i)` stays invalid and surfaces below.
  const lead = /^\(\?([a-z]*)\)/i.exec(body);
  if (lead) {
    const raw = lead[1] ?? "";
    // Ignore disable syntax like `(?i-m)` / unknown letters; keep i/m/s/u/y.
    const enable = raw.split("-")[0] ?? "";
    for (const c of enable) {
      if ("imsuy".includes(c) && !flags.includes(c)) flags += c;
    }
    body = body.slice(lead[0].length);
  }
  try {
    const re = new RegExp(body, flags);
    const rgFlags = [...flags].filter((c) => "ims".includes(c)).join("");
    const forRipgrep = rgFlags.length > 0 ? `(?${rgFlags})${body}` : body;
    return { re, forRipgrep };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      error:
        `invalid pattern: ${msg}\n` +
        `Walker fallback uses JavaScript RegExp; leading \`(?i)\`/\`(?m)\`/\`(?s)\` are mapped to ` +
        `JS flags. Prefer ripgrep syntax under the default \`rg\` backend. Received: ${JSON.stringify(pattern)}`,
    };
  }
}

/** ripgrep `-g` semantics: a glob without `/` matches the basename at any
 * depth; otherwise it matches the path relative to the search root.
 * `{a,b}` alternatives are expanded. */
function compileInclude(pattern: string): (rel: string) => boolean {
  const res = expandBraces(pattern).map((p) => ({ re: compileGlob(p), basename: !p.includes("/") }));
  return (rel) => {
    const norm = rel.split(sep).join("/");
    const name = norm.slice(norm.lastIndexOf("/") + 1);
    return res.some(({ re, basename }) => re.test(basename ? name : norm));
  };
}


function compileGlob(pattern: string): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i++;
        if (pattern[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") re += "[^/]";
    else if ("\\^$.|+(){}".includes(c)) re += "\\" + c;
    else re += c;
  }
  re += "$";
  return new RegExp(re);
}
