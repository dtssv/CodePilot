import { sensitivePathHit } from "@codepilot/sandbox/sandbox.js";
import { readsScriptFromStdin, type ShellInvocation } from "@codepilot/sandbox/shellParse.js";
import { pathsFromPatchHeaders } from "@codepilot/platform/patchPaths.js";
import { bashGrantText, bashView, normalizeBashPrimary } from "./bashView.js";
import { assignsUnsafeVariable, expandHome, isReadOnlySegment, type ParsedCommand } from "./commandSafety.js";
import type { PermissionLevel } from "@codepilot/contracts/permissions.js";
import { hostMatchesDomainPattern, urlHost } from "./networkDomains.js";
import { analyzeCodeModeScriptSource } from "./codeModeRisk.js";

// ---------------------------------------------------------------------------
// Rule matching
// ---------------------------------------------------------------------------

export { normalizeBashPrimary };

/** Alias of {@link normalizeBashPrimary}. */
export function stripLeadingCd(command: string): string {
  return normalizeBashPrimary(command);
}

/** A rule matching exactly `text`. Characters that rule syntax would read as a
 * wildcard, regex or keyword are bracketed: `rm [*].log` is not `rm *.log`. */
export function literalRule(toolName: string, text: string): string {
  let body = text.replace(/[*?]|\[(?=[*?/:[]\])/g, "[$&]");
  if (/^\/.*\/$/s.test(body)) body = `[/]${body.slice(1)}`;
  return `${toolName}(${body.replace(/^(argv|domain):/, "$1[:]")})`;
}

/** Whether a bash input requests per-command sandbox escalation (run this one
 * command without the OS jail). A plain boolean field on the bash input; kept
 * here so the preflight gate and the bash tool read it the same way. */
export function isSandboxEscalation(input: unknown): boolean {
  return !!input && typeof input === "object" && (input as Record<string, unknown>).escalate_sandbox === true;
}

/**
 * The sensitive read root a bash command names, or null. Words are read both
 * raw and unquoted, and resolved against every directory the command visits:
 * `cd ~/.codepilot && cat config.json` never spells the sensitive path. Globs
 * and computed names can still evade it, so it only adds an ask on top of the
 * OS sandbox.
 */
export function bashSensitiveReadHit(command: string, cwd: string): string | null {
  const view = bashView(command, cwd);
  const tokens = new Set(command.split(/[\s'"=;|&<>()`]+/));
  for (const { argv } of view.parsed.invocations) {
    for (const word of argv) for (const part of [word, ...word.split(/[=,\s'"()]+/)]) tokens.add(part);
  }
  for (const raw of tokens) {
    if (!raw || raw.startsWith("-")) continue;
    // curl `-d @file` / `-F field=@file` name the file after an `@`.
    const token = expandHome(raw.startsWith("@") ? raw.slice(1) : raw);
    if (token.startsWith("$")) continue;
    for (const dir of view.dirs) {
      const hit = sensitivePathHit(token, "read", dir);
      if (hit) return hit;
    }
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
  if (toolName === "notebook_edit" && typeof o.notebook_path === "string" && o.notebook_path.length > 0) {
    return o.notebook_path;
  }
  if (toolName === "bash") return typeof o.command === "string" ? o.command : undefined;
  if (toolName === "web_fetch") return typeof o.url === "string" ? o.url : undefined;
  if (toolName === "web_search") return typeof o.query === "string" ? o.query : undefined;
  if (toolName === "code_mode") return typeof o.code === "string" ? o.code : undefined;
  // Path aliases: `path` is canonical; `cwd` is the documented alias on
  // glob/grep and the working-dir target on harness_bridge.
  if (typeof o.path === "string" && o.path.length > 0) return o.path;
  if (typeof o.cwd === "string" && o.cwd.length > 0) return o.cwd;
  return undefined;
}

/** All write targets for tools that may touch multiple paths. */
export function extractWritePaths(toolName: string, input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  if (toolName === "apply_patch" && typeof o.patch === "string") {
    return pathsFromPatchHeaders(o.patch);
  }
  if (toolName === "notebook_edit" && typeof o.notebook_path === "string" && o.notebook_path.length > 0) {
    return [o.notebook_path];
  }
  if (typeof o.path === "string" && o.path) return [o.path];
  return [];
}

export const READ_ONLY_RULE = "(read-only command)";

/** First rule matching the whole command or any command it may run (chained,
 * nested in a substitution, or exec'd by a wrapper such as `sudo`/`sh -c`). */
export function firstSegmentMatch(rules: string[], command: string, parsed: ParsedCommand): string | null {
  if (rules.length === 0) return null;
  for (const text of [command, normalizeBashPrimary(command), ...parsed.commands]) {
    const hit = firstMatch(rules, "bash", text, { command: text });
    if (hit) return hit;
  }
  return null;
}

/** First rule that could match once the shell has expanded the command, when
 * the text alone cannot rule it out. */
export function firstUndecidableRule(rules: string[], parsed: ParsedCommand): string | null {
  for (const rule of rules) {
    const scoped = /^([A-Za-z0-9_*-]+)(?:\((.*)\))?$/s.exec(rule);
    const legacyRegex = rule.length > 1 && rule.startsWith("/") && rule.endsWith("/");
    if (!legacyRegex && !(scoped && matchToolName(scoped[1]!, "bash"))) continue;
    if (parsed.unresolved) return rule;
    const pattern = scoped?.[2]?.trim();
    if (pattern && parsed.invocations.some((run) => mayExpandInto(pattern, run))) return rule;
  }
  return null;
}

/** Whether expansions leave `pattern`'s fixed head, or the text after its
 * first wildcard, undecided. Regular expressions are only tested literally. */
function mayExpandInto(pattern: string, run: ShellInvocation): boolean {
  if (pattern.startsWith("/")) return false;
  const glob = pattern.startsWith("argv:")
    ? `${pattern
        .slice(5)
        .split(",")
        .map((s) => s.trim())
        .join(" ")} *`
    : pattern;
  const [prog = "", ...args] = run.argv;
  const text = [prog.slice(prog.lastIndexOf("/") + 1), ...args].join(" ").replace(/\$(?:HOME\b|\{HOME\})/g, "~");
  const at = text.search(/[$`]|\{[^{}]*,[^{}]*\}/);
  if (at < 0) return false;
  const fixed = text.slice(0, at);
  const wildcard = glob.search(/[*?]/);
  const head = wildcard < 0 ? glob : glob.slice(0, wildcard);
  if (head.startsWith(fixed)) return true;
  return run.open && fixed.startsWith(head) && wildcard >= 0 && /[^*?\s]/.test(glob.slice(wildcard));
}

/** True when some part of the command executes text that analysis cannot see:
 * a shell reading its script from stdin, or `eval`, which parses its argument
 * again at runtime. No reviewer short of a human can judge the payload. */
export function hasIndirectExecution(parsed: ParsedCommand): boolean {
  return parsed.invocations.some(({ argv }) => argv[0] === "eval" || readsScriptFromStdin(argv));
}

/** The allow rule that covers `command`, or null. A blanket `bash` grant
 * covers anything; scoped rules must cover each chained command (read-only
 * ones need no rule) and cannot vouch for substitutions or file writes. */
export function bashAllowRule(rules: string[], command: string, parsed: ParsedCommand, extraReadOnly?: ReadonlySet<string>): string | null {
  const blanket = rules.find((r) => matchToolName(r, "bash"));
  if (blanket) return blanket;
  // A rule spelling out this very command line, chain and all.
  const exact = [command.trim(), bashGrantText(command)].flatMap((text) => [`bash(${text})`, literalRule("bash", text)]).find((r) => rules.includes(r));
  if (exact) return exact;
  if (parsed.opaque || parsed.segments.length === 0 || assignsUnsafeVariable(parsed)) return null;
  let first: string | null = null;
  for (const seg of parsed.segments) {
    const hit = firstMatch(rules, "bash", seg, { command: seg }) ?? (isReadOnlySegment(seg, extraReadOnly) ? READ_ONLY_RULE : null);
    if (!hit) return null;
    if (!first || first === READ_ONLY_RULE) first = hit;
  }
  return first === READ_ONLY_RULE ? null : first;
}

export function firstMatch(rules: string[], toolName: string, primary: string | undefined, input: unknown): string | null {
  for (const rule of rules) {
    if (matchRule(rule, toolName, input, primary)) return rule;
  }
  return null;
}

/**
 * Match a single rule. `primary` may be omitted (recomputed from input).
 * Kept exported and total for unit tests.
 */
export function normalizeFileRulePath(path: string): string {
  let out = path.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  while (out.startsWith("./")) out = out.slice(2);
  return out;
}

export function matchRule(rule: string, toolName: string, input: unknown, primary?: string): boolean {
  // Legacy bare-regex form: "/^git (status|log)/" — matches bash commands
  // with the historical implicit word-boundary anchoring.
  if (rule.startsWith("/") && rule.endsWith("/") && rule.length > 1) {
    if (toolName !== "bash") return false;
    const arg = primary ?? ruleTextOf(toolName, input);
    if (arg === undefined) return false;
    let body = rule.slice(1, -1);
    if (!body.startsWith("^")) body = `^(?:.*\\s)?${body}`;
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
    const rawArg = primary ?? ruleTextOf(toolName, input);
    if (rawArg === undefined) return false;
    // File rules name a path. Slash direction and harmless `./` prefixes are
    // not part of the identity.
    const filePath = toolName !== "bash" && toolName !== "web_fetch" && toolName !== "web_search" && toolName !== "code_mode";
    const arg = filePath ? normalizeFileRulePath(rawArg) : rawArg;
    const pat = (filePath ? normalizeFileRulePath(argPattern!) : argPattern!).trim();
    if (toolName === "code_mode" && pat.startsWith("caps:")) {
      const profile = analyzeCodeModeScriptSource(arg);
      return !profile.opaque && `caps:${profile.key}` === pat;
    }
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

function ruleTextOf(toolName: string, input: unknown): string | undefined {
  const arg = extractPrimaryArg(toolName, input);
  return toolName === "bash" && arg !== undefined ? normalizeBashPrimary(arg) : arg;
}

function matchToolName(pattern: string, toolName: string): boolean {
  if (pattern === toolName) return true;
  if (pattern.includes("*")) return globMatch(pattern, toolName);
  return false;
}

/** Anchored glob: `*` → `.*`, `?` → `.`, `[x]` → `x` for the characters
 * {@link literalRule} brackets; everything else literal. */
function globMatch(pattern: string, value: string): boolean {
  const re =
    "^" +
    pattern
      .split(/(\[[*?/:[]\]|[*?])/)
      .map((part) => (part === "*" ? ".*" : part === "?" ? "." : escapeRegex(/^\[[*?/:[]\]$/.test(part) ? part[1]! : part)))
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

/** Strip leading scheduling/io wrappers (`time`, `timeout 5`, `nice -n 1`,
 * `nohup`, `command`, `builtin`, `noglob`, `stdbuf`) that do not change what
 * the wrapped command is, so `Bash(npm test *)` covers `time npm test`.
 * Conservative forms only:
 * unknown flag shapes stop the stripping rather than guess. */
export function stripSimpleWrappers(argv: readonly string[]): string[] {
  let rest = [...argv];
  for (;;) {
    const head = rest[0];
    if (head === undefined) return rest;
    if (head === "time" || head === "nohup" || head === "command" || head === "builtin" || head === "noglob") {
      rest = rest.slice(1);
      continue;
    }
    if (head === "stdbuf") {
      // `stdbuf -o0 cmd` — the io-buffer flags carry their value inline.
      let i = 1;
      while (/^-[ioe]./.test(rest[i] ?? "")) i++;
      if (i === 1) return rest;
      rest = rest.slice(i);
      continue;
    }
    if (head === "timeout" && rest.length > 2) {
      // Drop simple flags then the duration operand; anything exotic stops us.
      let i = 1;
      while (/^-[a-zA-Z]$/.test(rest[i] ?? "")) i++;
      if (rest[i] !== undefined && !rest[i]!.startsWith("-")) i++;
      if (i < 2 || i >= rest.length) return argv as string[];
      rest = rest.slice(i);
      continue;
    }
    if (head === "nice") {
      let i = 1;
      if (rest[i] === "-n" && rest[i + 1] !== undefined) i += 2;
      else if (/^-n\d/.test(rest[i] ?? "")) i++;
      if (i >= rest.length) return argv as string[];
      rest = rest.slice(i);
      continue;
    }
    return rest;
  }
}

function token0Equals(a: string, b: string): boolean {
  if (a === b) return true;
  // Host-executable equivalence: `/usr/bin/git` and `git` name the same
  // program for rule purposes, so a path-typed invocation still matches the
  // basename rule. Only the executable token is compared this way.
  const base = (t: string) => t.replace(/\\/g, "/").split("/").pop()!;
  return (a.includes("/") || b.includes("/")) && base(a) === base(b);
}

function argvPrefixMatches(prefix: readonly string[], argv: readonly string[]): boolean {
  if (argv.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (i === 0 ? !token0Equals(argv[i]!, prefix[i]!) : argv[i] !== prefix[i]) return false;
  }
  return true;
}

/** Structured execpolicy prefix match: every token in `prefix` must equal the
 * corresponding argv token in `command` (empty prefix never matches). */
function matchArgvPrefix(prefix: readonly string[], command: string): boolean {
  if (prefix.length === 0) return false;
  const argv = tokenizeShellArgv(command);
  if (argvPrefixMatches(prefix, argv)) return true;
  const stripped = stripSimpleWrappers(argv);
  return stripped.length !== argv.length && argvPrefixMatches(prefix, stripped);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
export function describeReason(level: PermissionLevel, toolName: string, input: unknown): string {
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
      if (toolName === "code_mode") {
        return `Tool code_mode will run a JavaScript script; nested tool calls are permission-checked separately.`;
      }
      return `Tool ${toolName} will execute a shell command.`;
    case "network":
      return `Tool ${toolName} will access the network.`;
  }
  void input;
  return `Tool ${toolName} requires permission.`;
}
