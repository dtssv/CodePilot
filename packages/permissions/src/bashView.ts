// What a bash call will run, and where. Every check that can tighten a verdict
// reads the command exactly as submitted; the shortened form exists only to
// record and recognise grants.

import { existsSync } from "node:fs";
import { checkDangerousCommand } from "@codepilot/sandbox/sandbox.js";
import { resolveHostPath } from "@codepilot/sandbox/sandbox.js";
import { parseShell } from "@codepilot/sandbox/shellParse.js";
import { effectiveBashCwd, expandHome, extractBashWriteTargets, type ParsedCommand, programWriteTargets } from "./commandSafety.js";

export interface BashView {
  source: string;
  parsed: ParsedCommand;
  /** Directory the call starts in. */
  cwd: string;
  /** Every directory some part of the command may run in, `cwd` first. */
  dirs: string[];
}

export function bashViewOf(toolName: string, input: unknown, sessionCwd: string): BashView | undefined {
  if (toolName !== "bash" || !input || typeof input !== "object") return undefined;
  const source = (input as Record<string, unknown>).command;
  if (typeof source !== "string") return undefined;
  return bashView(source, effectiveBashCwd(input, sessionCwd));
}

export function bashView(source: string, cwd: string): BashView {
  const parsed = parseShell(source);
  const dirs = new Set([cwd]);
  for (const { chdir } of [...parsed.invocations, ...parsed.writes]) {
    // A failed `cd` leaves later relative ones starting further up, so every
    // tail of the chain is a possible location.
    for (let i = 0; i < chdir.length; i++) dirs.add(enter(cwd, chdir.slice(i)));
  }
  return { source, parsed, cwd, dirs: [...dirs] };
}

/** Follow directory changes; one only known at runtime is skipped. */
function enter(from: string, chdir: string[]): string {
  return chdir.map(expandHome).reduce((dir, next) => (/[$`]/.test(next) ? dir : resolveHostPath(next, dir)), from);
}

/** Files the command writes, resolved against the directory in effect there. */
export function bashWritePaths(view: BashView): string[] {
  const out = new Set<string>();
  const add = (target: string, dir: string) => {
    const path = expandHome(target);
    if (!path || /[$`]/.test(path) || /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/.test(path)) return;
    out.add(resolveHostPath(path, dir));
  };
  for (const { argv, chdir } of view.parsed.invocations) {
    for (const target of programWriteTargets(argv)) add(target, enter(view.cwd, chdir));
  }
  for (const { target, chdir } of view.parsed.writes) add(target, enter(view.cwd, chdir));
  // The structure is incomplete, so fall back to scanning the text.
  if (view.parsed.unresolved) {
    for (const target of extractBashWriteTargets(view.source, view.parsed)) add(target, view.cwd);
  }
  return [...out];
}

/** Write targets paired with every place a relative one could land. */
export function possibleBashWrites(view: BashView): Array<{ target: string; dir: string }> {
  return extractBashWriteTargets(view.source, view.parsed).flatMap((target) => view.dirs.map((dir) => ({ target, dir })));
}

/** Path tokens worth a boundary check when a shell command reads them. Only
 * explicitly anchored/relative-escape spellings qualify so flags, bare
 * program words, and ordinary relative arguments do not become spurious
 * external reads; non-existent candidates are ignored because a failed read
 * cannot disclose anything (and this filters regex-like tokens such as
 * `sed '/foo/p'`). */
function isPathLikeReadToken(token: string): boolean {
  if (!token || token === "-" || token.startsWith("-")) return false;
  if (/[$`]/.test(token)) return false;
  if (/^(?:https?|ftp):\/\//i.test(token) || token.startsWith("//")) return false;
  if (/^\/dev\/(?:null|zero|stdout|stderr|tty|fd\/\d+)$/.test(token)) return false;
  if (token === "~" || token.startsWith("~/") || token.startsWith("~\\")) return true;
  if (token.startsWith("/") || /^[A-Za-z]:[\\/]/.test(token) || token.startsWith("\\\\")) return true;
  if (token === ".." || token.startsWith("../") || token.startsWith("..\\")) return true;
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(token);
}

/**
 * Directories and explicit external path operands a shell command may read.
 * Covers the invocation cwd, every inferred `cd`/`worktree` directory, and
 * anchored path-like arguments/input redirections that exist on disk. This is
 * deliberately best-effort like the write-target scan: opaque/dynamic paths
 * still fall back to the OS sandbox and prompt/safety floors.
 */
export function bashReadPaths(view: BashView): string[] {
  const out = new Set<string>(view.dirs);
  const addCandidate = (raw: string, base: string): void => {
    const expanded = expandHome(raw);
    if (!isPathLikeReadToken(expanded)) return;
    const abs = resolveHostPath(expanded, base);
    if (existsSync(abs)) out.add(abs);
  };
  for (const { argv, chdir } of view.parsed.invocations) {
    const base = enter(view.cwd, chdir);
    for (const arg of argv.slice(1)) {
      addCandidate(arg, base);
      const eq = arg.indexOf("=");
      if (eq > 0) addCandidate(arg.slice(eq + 1), base);
    }
  }
  // Input redirections (`< file`) are not part of argv; scan the raw source
  // for explicit anchored targets. `<<`/`<<<` are excluded.
  const inputRedir = /(?:^|[\s;&|(])<(?![<&])\s*('[^']*'|"[^"]*"|[^\s;&|<>()]+)/g;
  let m: RegExpExecArray | null;
  while ((m = inputRedir.exec(view.source)) !== null) {
    const raw = m[1]!.replace(/^(['"])([\s\S]*)\1$/, "$2");
    addCandidate(raw, view.cwd);
  }
  // If the syntax walk could not produce invocations (e.g. a Windows path
  // quoted with backslashes the portable parser rejects), fall back to raw
  // token scanning for anchored path arguments.
  if (view.parsed.invocations.length === 0 || view.parsed.unresolved) {
    const tokenRe = /'([^']*)'|"([^"]*)"|([^\s;&|<>()]+)/g;
    while ((m = tokenRe.exec(view.source)) !== null) {
      const raw = m[1] ?? m[2] ?? m[3] ?? "";
      addCandidate(raw, view.cwd);
    }
  }
  return [...out];
}

/** `cd dir` or `echo …` that contributes nothing to what a grant covers. */
function isNoisePrefix(segment: string): boolean {
  return /^(?:cd|echo)(?:\s|$)/.test(segment) && !/[|<>`]|\$\(/.test(segment);
}

/** The command without leading navigation and labels. */
export function normalizeBashPrimary(command: string): string {
  let rest = command.trim();
  for (;;) {
    const segment = parseShell(rest).segments[0];
    if (!segment || !rest.startsWith(segment) || !isNoisePrefix(segment)) return rest;
    const connector = /^[ \t]*(?:&&|;(?!;)|\n)[ \t]*/.exec(rest.slice(segment.length));
    if (!connector) return rest;
    rest = rest.slice(segment.length + connector[0].length).trim();
  }
}

/** The text an "always allow" records. A destructive command keeps its
 * navigation: `rm -rf .` means something else in another directory. */
export function bashGrantText(command: string): string {
  return checkDangerousCommand(command).dangerous ? command.trim() : normalizeBashPrimary(command);
}
