// Post-write step shared by the file-writing tools (write_file, edit_file,
// apply_patch): run the configured formatters on each touched file, then
// report language-server errors that appeared since the model last saw that
// file's errors. Everything here is best-effort — a formatter or language
// server failure never fails the edit; it only shapes the note appended to
// the tool result.

import { exec, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, relative } from "node:path";
import { hashFileContent } from "./fsObservation.js";
import { builtinFormatters, makeProbe, type BuiltinFormatter } from "./formattersBuiltin.js";
import { lspPath } from "./lsp.js";
import { shellQuote, wrapCommand, type ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import type { Diagnostic } from "@codepilot/contracts/diagnostics.js";

/** Narrow context slice post-write hooks actually consume — consumer-owned
 * interface (dependency inversion): the full ToolContext satisfies it
 * structurally, so workspace never imports the tools folder for it. */
interface PostWriteContext {
  cwd: string;
  sandbox?: ResolvedSandbox | undefined;
  signal?: AbortSignal | undefined;
  reobserveFile?: ((absPath: string, stat: { mtimeMs: number; size: number }, contentHash?: string) => void) | undefined;
}

interface FormatterEntry {
  /** argv; `$FILE` is replaced with the absolute path of the written file.
   * The project's `node_modules/.bin` is on PATH. */
  command: string[];
  /** Extensions this formatter handles, with the dot (e.g. ".ts"). */
  extensions: string[];
  disabled?: boolean | undefined;
  environment?: Record<string, string> | undefined;
}

interface PostWriteOptions {
  formatters?: Record<string, FormatterEntry> | undefined;
  /** Fresh diagnostics for `absPath` after a write; null when unavailable. */
  diagnostics?: ((absPath: string, cwd: string) => Promise<Diagnostic[] | null>) | undefined;
}

/** Returns a note to append to the tool result ("" when there is nothing to say). */
export type PostWrite = (absPaths: string[], ctx: PostWriteContext) => Promise<string>;

const FORMATTER_TIMEOUT_MS = 30_000;
/** Files checked per write; a large apply_patch reports on the first few. */
const MAX_DIAGNOSTIC_FILES = 5;
const MAX_ERRORS_PER_FILE = 20;

const errorKey = (d: Diagnostic): string => `${d.source ?? ""}|${d.code ?? ""}|${d.message}`;

function quoteWindowsCommandArg(arg: string): string {
  if (arg.length > 0 && !/[\s"&|<>^()%!]/u.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

function runFormatter(entry: FormatterEntry, file: string, ctx: PostWriteContext): Promise<string | null> {
  const argv = entry.command.map((a) => a.split("$FILE").join(file));
  let bin = argv[0]!;
  let args = argv.slice(1);
  if (ctx.sandbox && process.platform !== "win32") {
    const wrapped = wrapCommand(argv.map(shellQuote).join(" "), ctx.sandbox);
    if (wrapped.sandboxed) {
      bin = wrapped.shell ?? "/bin/sh";
      args = [...(wrapped.shellArgs ?? ["-c"]), wrapped.command];
    }
  }
  return new Promise((resolveRun) => {
    const opts = {
      cwd: ctx.cwd,
      env: { ...process.env, PATH: lspPath(ctx.cwd), ...entry.environment },
      timeout: FORMATTER_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    };
    const onDone = (err: Error | null, _stdout: string, stderr: string) => {
      if (!err) return resolveRun(null);
      const detail =
        String(stderr || err.message)
          .trim()
          .split(/\r?\n/)[0] ?? "";
      resolveRun(detail.slice(0, 200) || "failed");
    };
    if (process.platform === "win32") {
      // cmd.exe needs a single properly quoted command line: passing an argv
      // array through a shell mangles quoted arguments (e.g. a Node path with
      // spaces) and breaks `.cmd` formatter shims.
      const line = [bin, ...args].map(quoteWindowsCommandArg).join(" ");
      exec(line, opts, onDone);
    } else {
      execFile(bin, args, opts, onDone);
    }
  });
}

export function createPostWrite(opts: PostWriteOptions): PostWrite {
  const formatters = Object.entries(opts.formatters ?? {}).filter(([, f]) => !f.disabled && f.command.length > 0);
  // A configured entry with `disabled: true` suppresses the same-named
  // builtin, so a project can opt out of detection without replacing it.
  const suppressed = new Set(
    Object.entries(opts.formatters ?? {})
      .filter(([, f]) => f.disabled)
      .map(([name]) => name),
  );
  const builtins = builtinFormatters().filter((b) => !suppressed.has(b.name));
  // Positive detections memoize per formatter+directory; negatives do not —
  // a project that gains biome.json or a manifest dependency mid-session
  // starts formatting on the next write instead of staying silent.
  const detectCache = new Map<string, string[]>();
  const detect = async (builtin: BuiltinFormatter, fileDir: string, cwd: string): Promise<string[] | false> => {
    const key = `${builtin.name}:${fileDir}`;
    const cached = detectCache.get(key);
    if (cached) return cached;
    const argv: string[] | false = await builtin.detect(makeProbe(cwd, fileDir)).catch((): false => false);
    if (argv !== false) detectCache.set(key, argv);
    return argv;
  };
  // file → error keys last shown to the model, so unchanged pre-existing errors
  // aren't repeated after every edit. Replaced (not merged) on each check, so a
  // fixed-then-reintroduced error is reported again.
  const reported = new Map<string, Set<string>>();

  const format = async (files: string[], ctx: PostWriteContext): Promise<string[]> => {
    const notes: string[] = [];
    for (const file of files) {
      const ext = extname(file).toLowerCase();
      const matching = formatters.filter(([, f]) => f.extensions.some((e) => e.toLowerCase() === ext));
      // Extensions a configured entry covers never fall through to detection:
      // explicit configuration is the whole story for them. Everything else
      // probes the builtin chain in precedence order — first success wins.
      let chain: Array<[string, FormatterEntry]> = matching;
      if (chain.length === 0 && builtins.length > 0) {
        const detected: Array<[string, FormatterEntry]> = [];
        for (const builtin of builtins) {
          if (!builtin.extensions.some((e) => e.toLowerCase() === ext)) continue;
          const argv = await detect(builtin, dirname(file), ctx.cwd);
          if (argv) detected.push([builtin.name, { command: argv, extensions: [] }]);
        }
        chain = detected;
      }
      if (chain.length === 0) continue;
      const before = await readFile(file).catch(() => null);
      if (before === null) continue;
      const ran: string[] = [];
      const detectedChain = matching.length === 0;
      for (const [name, entry] of chain) {
        if (ctx.signal?.aborted) return notes;
        const failure = await runFormatter(entry, file, ctx);
        if (failure) {
          notes.push(`formatter ${name} failed on ${relative(ctx.cwd, file)}: ${failure}`);
        } else {
          ran.push(name);
          // Detected chains are alternatives, not layers: once one formatter
          // reformats the file, running the next would fight over style.
          if (detectedChain) break;
        }
      }
      const after = await readFile(file).catch(() => null);
      if (after === null || after.equals(before)) continue;
      try {
        const s = await stat(file);
        ctx.reobserveFile?.(file, { mtimeMs: s.mtimeMs, size: s.size }, hashFileContent(after));
      } catch {
        /* best-effort */
      }
      notes.push(`${relative(ctx.cwd, file)} was reformatted by ${ran.join(", ")}; re-read it before editing text you have not seen since.`);
    }
    return notes;
  };

  const check = async (files: string[], ctx: PostWriteContext): Promise<string[]> => {
    const getDiagnostics = opts.diagnostics;
    if (!getDiagnostics) return [];
    const results = await Promise.all(
      files.slice(0, MAX_DIAGNOSTIC_FILES).map(async (file) => ({
        file,
        diags: await getDiagnostics(file, ctx.cwd).catch(() => null),
      })),
    );
    const out: string[] = [];
    for (const { file, diags } of results) {
      if (diags === null) continue;
      const errors = diags.filter((d) => d.severity === "error");
      const seen = reported.get(file) ?? new Set<string>();
      const fresh = errors.filter((d) => !seen.has(errorKey(d)));
      reported.set(file, new Set(errors.map(errorKey)));
      const rel = relative(ctx.cwd, file) || file;
      const remaining = errors.length - fresh.length;
      if (fresh.length === 0) {
        if (remaining > 0) out.push(`${rel}: ${remaining} previously reported error(s) still present`);
        continue;
      }
      fresh.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
      for (const d of fresh.slice(0, MAX_ERRORS_PER_FILE)) {
        const src = d.source ? ` [${d.source}${d.code !== undefined ? `:${d.code}` : ""}]` : "";
        out.push(`${rel}:${d.line}${d.column ? `:${d.column}` : ""} error${src} ${d.message}`);
      }
      if (fresh.length > MAX_ERRORS_PER_FILE) {
        out.push(`${rel}: …and ${fresh.length - MAX_ERRORS_PER_FILE} more new error(s)`);
      }
      if (remaining > 0) out.push(`${rel}: plus ${remaining} previously reported error(s) still present`);
    }
    return out;
  };

  return async (absPaths, ctx) => {
    try {
      const files = [...new Set(absPaths)].filter((p) => existsSync(p));
      if (files.length === 0 || ctx.signal?.aborted) return "";
      const formatNotes = formatters.length > 0 || builtins.length > 0 ? await format(files, ctx) : [];
      const errorLines = ctx.signal?.aborted ? [] : await check(files, ctx);
      let note = "";
      if (formatNotes.length > 0) note += `\n${formatNotes.join("\n")}`;
      if (errorLines.length > 0) note += `\nLanguage-server errors after this write:\n${errorLines.join("\n")}`;
      return note;
    } catch {
      return "";
    }
  };
}
