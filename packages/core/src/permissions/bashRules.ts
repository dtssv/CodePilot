import { homedir } from "node:os";
import { sensitivePathHit } from "../sandbox/sandbox.js";
import { parseShell } from "../sandbox/shellParse.js";
import { pathsFromPatchHeaders } from "../paths/patchPaths.js";
import { isReadOnlySegment, type ParsedCommand } from "./commandSafety.js";
import type { PermissionLevel } from "../types/permissions.js";
import { hostMatchesDomainPattern, urlHost } from "./networkDomains.js";

// ---------------------------------------------------------------------------
// Rule matching
// ---------------------------------------------------------------------------

/**
 * Strip leading `cd`/`echo` prefixes from a bash command so allow rules
 * match the real probe (e.g. `cd x && grep …` → `grep …`). Never drops a
 * trailing dangerous segment — deny rules still see the normalised rest.
 */
export function stripLeadingCd(command: string): string {
  return normalizeBashPrimary(command);
}

/**
 * Drop only real top-level `cd` / `echo` segments (via the shell parser).
 * A regex-over-the-source pass would also rewrite `cd` text that lives inside
 * a heredoc body or a quoted string that happens to sit after a connector
 * the regex mis-reads — the parser's segment list does not.
 */
export function normalizeBashPrimary(command: string): string {
  let rest = command.trim();
  for (;;) {
    const parsed = parseShell(rest);
    const seg = parsed.segments[0];
    if (!seg) break;
    if (!isNoisePrefixSegment(seg)) break;
    const next = dropLeadingSegment(rest, seg);
    if (next === null || next === rest) break;
    rest = next.trim();
  }
  return rest;
}

/** `cd dir` or `echo …` with no pipe/redir — disposable navigation / labels. */
function isNoisePrefixSegment(seg: string): boolean {
  const s = seg.trim();
  if (/[|<>]/.test(s)) return false;
  if (/^cd(?:\s+|$)/.test(s)) return true;
  if (/^echo(?:\s|$)/.test(s)) return true;
  return false;
}

/** Remove `seg` and one following `&&` / `;` / newline connector from `src`. */
function dropLeadingSegment(src: string, seg: string): string | null {
  const idx = src.indexOf(seg);
  if (idx < 0) return null;
  let i = idx + seg.length;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
  if (src.startsWith("&&", i)) i += 2;
  else if (src[i] === ";") i += 1;
  else if (src[i] === "\n") i += 1;
  else return null;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
  return src.slice(i);
}

/**
 * Build the session allow rule for "always allow" on a bash command. Input is
 * the already-normalised primary; the grant covers exactly that command line.
 */
export function suggestBashRule(primary: string): string {
  return `bash(${primary})`;
}

/** Whether a bash input requests per-command sandbox escalation (run this one
 * command without the OS jail). A plain boolean field on the bash input; kept
 * here so the preflight gate and the bash tool read it the same way. */
export function isSandboxEscalation(input: unknown): boolean {
  return (
    !!input &&
    typeof input === "object" &&
    (input as Record<string, unknown>).escalate_sandbox === true
  );
}

/**
 * The sensitive read root a bash command names, or null. A token heuristic
 * (`~` / `$HOME` expanded, flags skipped) — it can be evaded by globbing or
 * string building, so it only adds an ask on top of the OS sandbox; it is not
 * the sole guard.
 */
export function bashSensitiveReadHit(command: string, cwd: string): string | null {
  const home = homedir();
  for (const raw of command.split(/[\s'"=;|&<>()`]+/)) {
    if (!raw || raw.startsWith("-")) continue;
    // curl `-d @file` / `-F field=@file` name the file after an `@`.
    let token = raw.startsWith("@") ? raw.slice(1) : raw;
    if (token === "~" || token.startsWith("~/")) token = home + token.slice(1);
    else if (token.startsWith("${HOME}")) token = home + token.slice(7);
    else if (token.startsWith("$HOME")) token = home + token.slice(5);
    if (token.startsWith("$")) continue;
    const hit = sensitivePathHit(token, "read", cwd);
    if (hit) return hit;
  }
  return null;
}

/** Public wrapper over the internal primary-argument extractor, for callers
 * (e.g. the permission classifier) that need the command / path / url / query a
 * call centres on without re-implementing the per-tool field mapping. */
export function primaryArgOf(toolName: string, input: unknown): string | undefined {
  return extractPrimaryArg(toolName, input);
}

/** Tools' primary argument extractor. */
export function extractPrimaryArg(toolName: string, input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  if (toolName === "apply_patch" && typeof o.patch === "string") {
    return pathsFromPatchHeaders(o.patch)[0];
  }
  const field =
    toolName === "bash"
      ? "command"
      : toolName === "web_fetch"
        ? "url"
        : toolName === "web_search"
          ? "query"
          : "path" in o
            ? "path"
            : undefined;
  if (field && typeof o[field] === "string") {
    const raw = o[field] as string;
    return toolName === "bash" ? normalizeBashPrimary(raw) : raw;
  }
  return undefined;
}

/** All write targets for tools that may touch multiple paths. */
export function extractWritePaths(toolName: string, input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  if (toolName === "apply_patch" && typeof o.patch === "string") {
    return pathsFromPatchHeaders(o.patch);
  }
  if (typeof o.path === "string" && o.path) return [o.path];
  return [];
}

export const READ_ONLY_RULE = "(read-only command)";

/** First rule matching the whole command or any command it may run (chained,
 * nested in a substitution, or exec'd by a wrapper such as `sudo`/`sh -c`). */
export function firstSegmentMatch(rules: string[], command: string, parsed: ParsedCommand): string | null {
  const whole = firstMatch(rules, "bash", command, { command });
  if (whole) return whole;
  for (const seg of parsed.commands) {
    const hit = firstMatch(rules, "bash", seg, { command: seg });
    if (hit) return hit;
  }
  return null;
}

/** Shells that execute their standard input when invoked with no script
 * operand — the canonical arbitrary-execution envelope (`… | sh`). */
const STDIN_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash"]);

/** True when the command delegates execution to an indirect executor whose
 * payload static analysis cannot see: a bare shell with no script operand
 * (its program arrives through stdin, a pipe or a heredoc — pure data to the
 * parser), or `eval` (re-parses its argument at runtime, so quoting games and
 * variable indirection re-enter the execution path). Scoped allow rules
 * already fail closed on these because segments never spell the payload;
 * this detector exists so severity can treat them as a hard floor — the
 * adjudicator only ever sees the envelope, never the program. */
export function hasIndirectExecution(parsed: ParsedCommand): boolean {
  for (const seg of parsed.segments) {
    // Loose tokenization is sufficient: detection only needs the head word
    // and whether any positional operand exists. Quotes are stripped after
    // splitting — a quoted head still names the same executable.
    const tokens = seg.split(/\s+/).filter(Boolean);
    // Skip leading VAR=value assignments — they prefix the real command.
    let head = 0;
    while (head < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[head]!)) head += 1;
    const headWord = (tokens[head] ?? "").replace(/["']/g, "");
    if (headWord === "eval") return true;
    if (STDIN_SHELLS.has(headWord)) {
      // `-c` carries its program inline (statically visible); any positional
      // operand names a script file. Everything else — bare, flag-only — is a
      // stdin executor.
      const args = tokens.slice(head + 1);
      const hasDashC = args.includes("-c");
      // Redirect tokens (`<<EOF`, `2>err`, `<in`) are not script operands —
      // a heredoc or pipe is exactly the stdin channel being detected.
      const hasPositional = args.some((t) => !t.startsWith("-") && t !== "--" && !/^(?:\d*[<>])/.test(t));
      if (!hasDashC && !hasPositional) return true;
    }
  }
  return false;
}

/** The allow rule that covers `command`, or null. A blanket `bash` grant
 * covers anything; scoped rules must cover each chained command (read-only
 * ones need no rule) and cannot vouch for substitutions or file writes. */
export function bashAllowRule(
  rules: string[],
  command: string,
  parsed: ParsedCommand,
  extraReadOnly?: ReadonlySet<string>,
): string | null {
  const blanket = rules.find((r) => matchToolName(r, "bash"));
  if (blanket) return blanket;
 // A wildcard-free rule spelling out the exact command line (chain and all).
  const exact = firstMatch(rules, "bash", command, { command });
  if (exact && !exact.includes("*") && !exact.startsWith("/")) return exact;
  if (parsed.opaque || parsed.segments.length === 0) return null;
  let first: string | null = null;
  for (const seg of parsed.segments) {
    const hit = firstMatch(rules, "bash", seg, { command: seg }) ?? (isReadOnlySegment(seg, extraReadOnly) ? READ_ONLY_RULE : null);
    if (!hit) return null;
    if (!first || first === READ_ONLY_RULE) first = hit;
  }
  return first === READ_ONLY_RULE ? null : first;
}

export function firstMatch(
  rules: string[],
  toolName: string,
  primary: string | undefined,
  input: unknown
): string | null {
  for (const rule of rules) {
    if (matchRule(rule, toolName, input, primary)) return rule;
  }
  return null;
}

/**
 * Match a single rule. `primary` may be omitted (recomputed from input).
 * Kept exported and total for unit tests.
 */
export function matchRule(
  rule: string,
  toolName: string,
  input: unknown,
  primary?: string
): boolean {
 // Legacy bare-regex form: "/^git (status|log)/" — matches bash commands
 // with the historical implicit word-boundary anchoring.
  if (rule.startsWith("/") && rule.endsWith("/") && rule.length > 1) {
    if (toolName !== "bash") return false;
    const arg = primary ?? extractPrimaryArg(toolName, input);
    if (arg === undefined) return false;
    let body = rule.slice(1, -1);
    if (!body.startsWith("^")) body = "^(?:.*\\s)?" + body;
    try {
      return new RegExp(body).test(arg);
    } catch {
      return false;
    }
  }
  const scoped = rule.match(/^([A-Za-z0-9_*-]+)\((.*)\)$/s);
  if (scoped) {
    const [, toolPart, argPattern] = scoped;
    if (!matchToolName(toolPart!, toolName)) return false;
    const arg = primary ?? extractPrimaryArg(toolName, input);
    if (arg === undefined) return false;
    const pat = argPattern!.trim();
    // Domain rule: `web_fetch(domain:docs.foo.dev)` / `web_fetch(domain:*.foo.dev)`
    // matches the host of a URL primary argument. (A web_search provider host
    // is not in the input; the policy matches it against the tool's network
    // target instead — see networkDomains.firstDomainRuleMatch.)
    if (pat.startsWith("domain:")) {
      const host = urlHost(arg);
      return host !== undefined && hostMatchesDomainPattern(host, pat.slice("domain:".length));
    }
    if (pat.startsWith("/") && pat.endsWith("/") && pat.length > 1) {
      try {
        return new RegExp(pat.slice(1, -1)).test(arg);
      } catch {
        return false;
      }
    }
    // Structured argv prefix rule: `bash(argv:npm,test)` or `bash(argv:git,status)`
    // matches parsed shell argv tokens rather than raw text globs.
    if (toolName === "bash" && pat.startsWith("argv:")) {
      const prefix = pat
        .slice("argv:".length)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return matchArgvPrefix(prefix, arg);
    }
    // A trailing " *" (prefix rule) also matches the bare prefix itself:
    // "bash(npm test *)" covers both "npm test" and "npm test -- --watch".
    if (pat.endsWith(" *")) {
      const base = pat.slice(0, -2);
      if (toolName === "bash" && !base.includes("*") && !base.includes("?")) {
        const prefix = tokenizeShellArgv(base);
        if (prefix.length > 0 && matchArgvPrefix(prefix, arg)) return true;
      }
      if (arg === base) return true;
    }
    return globMatch(pat, arg);
  }
  return matchToolName(rule, toolName);
}

function matchToolName(pattern: string, toolName: string): boolean {
  if (pattern === toolName) return true;
  if (pattern.includes("*")) return globMatch(pattern, toolName);
  return false;
}

/** Anchored glob: `*` → `.*`, `?` → `.`; everything else literal. */
function globMatch(pattern: string, value: string): boolean {
  const re =
    "^" +
    pattern
      .split(/(\*|\?)/)
      .map((part) =>
        part === "*" ? ".*" : part === "?" ? "." : escapeRegex(part)
      )
      .join("") +
    "$";
  try {
    return new RegExp(re, "s").test(value);
  } catch {
    return false;
  }
}

/** Tokenize a single shell command segment into argv words (respecting quotes & escapes). */
export function tokenizeShellArgv(command: string): string[] {
  const argv: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += command[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      cur += command[++i]!;
      inToken = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        argv.push(cur);
        cur = "";
        inToken = false;
      }
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (inToken) argv.push(cur);
  return argv;
}

/** Structured execpolicy prefix match: every token in `prefix` must equal the
 * corresponding argv token in `command` (empty prefix never matches). */
export function matchArgvPrefix(prefix: readonly string[], command: string): boolean {
  if (prefix.length === 0) return false;
  const argv = tokenizeShellArgv(command);
  if (argv.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (argv[i] !== prefix[i]) return false;
  }
  return true;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
export function describeReason(
  level: PermissionLevel,
  toolName: string,
  input: unknown
): string {
  switch (level) {
    case "read":
      return `Read-only tool (${toolName})`;
    case "write":
      return `Tool ${toolName} will modify files.`;
    case "execute":
      if (toolName === "bash_kill") return `Stop a background shell job (SIGTERM).`;
      if (toolName === "write_stdin") {
        return `Send input to a background shell job's stdin.`;
      }
      return `Tool ${toolName} will execute a shell command.`;
    case "network":
      return `Tool ${toolName} will access the network.`;
  }
  void input;
  return `Tool ${toolName} requires permission.`;
}
