// glob: filesystem glob matching. Uses the packaged ripgrep `--files` binary
// (same as grep) for .gitignore + modified sort.

import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ToolDef } from "@codepilot/kernel/types.js";
import { toPosixPath } from "@codepilot/platform/posixPath.js";
import { z } from "zod";
import { resolveRgBinary } from "./grepRipgrep.js";
import { guardPath, rgDefaultDirExcludeArgs, rgRuntimeExcludeArgs, rgVcsExcludeArgs, sliceWithinCap, stripLeadingDotSlash } from "./shared.js";

/** Wall-clock cap for ripgrep `--files` (aligned with grep). */
const RG_TIMEOUT_MS = 30_000;
/** Inline preview cap for a file listing; larger listings spill to an artifact
 * like grep so a broad glob cannot dump thousands of paths into context. */
const HEAD_CHARS = 6_000;

const schema = z.object({
  pattern: z.string().describe('Glob pattern (e.g. "src/**/*.ts").'),
  cwd: z.string().optional().describe("Base directory."),
  path: z.string().optional().describe("Base directory (alias of cwd)."),
  maxResults: z.number().int().positive().max(10_000).optional().describe("Max matches (default 250)."),
  offset: z.number().int().nonnegative().optional().describe("Skip this many matches."),
  type: z.string().optional().describe("ripgrep --type filter (e.g. ts, py)."),
  includeIgnored: z.boolean().optional().describe("Include gitignored/hard-ignored dirs."),
});

const outputSchema = z.object({
  files: z.array(z.string()),
  truncated: z.boolean(),
});

export const globTool: ToolDef<typeof schema> = {
  name: "glob",
  exposure: "direct",
  description:
    "Find files by glob (`src/**/*.ts`) using packaged ripgrep (gitignore-aware, modified-sorted). Prefer over shell find. Use grep for contents. Parallel-safe.",
  inputSchema: schema,
  outputSchema,
  permission: "read",
  permissionDomain: { kind: "content" },
  spillThreshold: HEAD_CHARS,
  async execute(input, ctx) {
    const baseIn = input.path ?? input.cwd ?? ".";
    const guard = await guardPath(ctx, baseIn, "read");
    if (guard) return guard;
    const base = resolve(ctx.cwd, baseIn);
    const max = input.maxResults ?? 250;
    const offset = input.offset ?? 0;
    const includeIgnored = input.includeIgnored === true;
    const fileType = input.type?.trim() || undefined;
    // Fetch offset+max (+1) so truncation is only reported when more exist.
    const fetchCap = max + offset + 1;
    const pattern = stripLeadingDotSlash(input.pattern);
    // Validate ahead of search: a malformed pattern must come back as
    // a parameter-naming error, never as an uncaught regex SyntaxError.
    try {
      compileGlob(pattern);
    } catch (err) {
      return {
        content: `malformed glob pattern "${pattern}": ${err instanceof Error ? err.message : String(err)} — fix the pattern parameter`,
        isError: true,
      };
    }
    const viaRg = await runRgFiles(base, pattern, fetchCap, includeIgnored, ctx.signal, fileType);
    if (viaRg === null) {
      return {
        content: "ripgrep is required for glob; the packaged binary is missing or failed its integrity check",
        isError: true,
      };
    }
    const matches = viaRg;
    if (matches.length === 0) {
      return {
        content: "(no matches)",
        structuredContent: { files: [], truncated: false },
      };
    }
    const paged = offset > 0 ? matches.slice(offset) : matches;
    const capped = paged.length > max;
    const shown = capped ? paged.slice(0, max) : paged;
    const fullBody = shown.join("\n");
    let body = fullBody;
    let artifactRef: string | undefined;
    if (fullBody.length > HEAD_CHARS) {
      try {
        artifactRef = await ctx.artifact(fullBody, `glob:${pattern.slice(0, 60)}`);
      } catch {
        /* best-effort spill; the capped preview below still bounds context */
      }
      const head = sliceWithinCap(fullBody, HEAD_CHARS);
      const omitted = fullBody.length - head.length;
      body = artifactRef
        ? `${shown.length} files (${fullBody.length.toLocaleString()} chars; showing the first ${head.length.toLocaleString()}).\n${head}\n\n[... ${omitted.toLocaleString()} chars omitted; full file list in artifact ${artifactRef} — use read_artifact, or narrow the pattern / maxResults ...]`
        : `${shown.length} files (${fullBody.length.toLocaleString()} chars; showing the first ${head.length.toLocaleString()}).\n${head}\n\n[... ${omitted.toLocaleString()} chars omitted; narrow the pattern or use maxResults/offset ...]`;
    }
    const pageNote = offset > 0 || fileType ? `[appliedOffset=${offset}; appliedLimit=${max}${fileType ? `; type=${fileType}` : ""}]\n` : "";
    return {
      ...(artifactRef ? { artifactRef } : {}),
      content: capped ? `${pageNote}${body}\n\n[truncated at ${max} results; narrow the pattern or raise maxResults]` : `${pageNote}${body}`,
      structuredContent: { files: shown, truncated: capped },
    };
  },
};

/** rg --files --glob --sort=modified. Returns null when rg is unavailable. */
async function runRgFiles(cwd: string, pattern: string, cap: number, includeIgnored: boolean, signal?: AbortSignal, type?: string): Promise<string[] | null> {
  const bin = await resolveRgBinary();
  if (!bin) return null;
  // `--no-config`: block host RIPGREP_CONFIG_PATH / `--pre` injection.
  // Streaming (no `--sort`) lets a capped search stop early instead of
  // forcing a full-tree stat+sort before the first result; the collected
  // page is ordered by mtime locally below.
  const args = ["--no-config", "--files", "--color=never", "--glob", pattern];
  if (type) args.push("--type", type);
  // Match grep: always search hidden non-ignored paths (e.g. `.github/`).
  args.push("--hidden");
  if (includeIgnored) args.push("--no-ignore");
  // Always exclude VCS + CodePilot runtime dirs; mirror walker basenames unless
  // includeIgnored opens them.
  args.push(...rgVcsExcludeArgs(), ...rgRuntimeExcludeArgs());
  if (!includeIgnored) args.push(...rgDefaultDirExcludeArgs());
  return new Promise((resolveHits) => {
    let child: import("node:child_process").ChildProcessWithoutNullStreams;
    try {
      child = spawn(bin, args, { cwd });
    } catch {
      resolveHits(null);
      return;
    }
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const sortByMtime = (list: string[]): string[] => {
      if (list.length <= 1) return list;
      return list
        .map((file) => {
          let mtime = 0;
          try {
            mtime = statSync(join(cwd, file)).mtimeMs;
          } catch {
            /* vanished between walk and sort */
          }
          return { file, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file))
        .map((entry) => entry.file);
    };
    const finish = (v: string[] | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
      resolveHits(v === null ? null : sortByMtime(v));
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
    const hits: string[] = [];
    let buf = "";
    const onAbort = (): void => {
      killChild();
      finish(hits.length > 0 ? hits : null);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    timer = setTimeout(() => {
      killChild();
      finish(hits.length > 0 ? hits : null);
    }, RG_TIMEOUT_MS);
    child.stdout?.setEncoding("utf-8");
    child.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.length === 0) continue;
        hits.push(toPosixPath(line));
        if (hits.length >= cap) {
          killChild();
          finish(hits);
          return;
        }
      }
    });
    child.on("error", () => {
      finish(null);
    });
    child.on("close", () => {
      if (settled) return;
      if (buf.trim()) hits.push(toPosixPath(buf.trim()));
      finish(hits);
    });
  });
}

function compileGlob(pattern: string): RegExp {
  // Translate glob → regex (`*`, `**`, `?`, character classes).
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i++;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      // An unterminated class is a malformed glob, not a literal bracket —
      // throwing here lets the entry validation name the parameter.
      const end = pattern.indexOf("]", i);
      if (end < 0) throw new Error("unterminated character class");
      re += pattern.slice(i, end + 1);
      i = end;
    } else if ("\\^$.|+(){}".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  re += "$";
  return new RegExp(re);
}
