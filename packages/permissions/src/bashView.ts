// What a bash call will run, and where. Every check that can tighten a verdict
// reads the command exactly as submitted; the shortened form exists only to
// record and recognise grants.

import { isAbsolute, resolve } from "node:path";
import { checkDangerousCommand } from "@codepilot/sandbox/sandbox.js";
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
  return chdir.map(expandHome).reduce((dir, next) => (/[$`]/.test(next) ? dir : resolve(dir, next)), from);
}

/** Files the command writes, resolved against the directory in effect there. */
export function bashWritePaths(view: BashView): string[] {
  const out = new Set<string>();
  const add = (target: string, dir: string) => {
    const path = expandHome(target);
    if (!path || /[$`]/.test(path) || /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/.test(path)) return;
    out.add(isAbsolute(path) ? resolve(path) : resolve(dir, path));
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
