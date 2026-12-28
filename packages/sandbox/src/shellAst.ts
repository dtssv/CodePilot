// AST-based bash command analysis for permission decisions, built on
// tree-sitter-bash (shellAstRuntime.ts). The grammar — not hand-written
// lexing — owns quoting, escapes, line continuations, comments, heredocs,
// substitutions and compound structure; this module walks the syntax tree
// with an explicit whitelist of node types and reproduces the extraction
// contract the permission pipeline matches against. Any node type outside
// the whitelist marks the parse opaque: unknown structure means extraction
// cannot be proven complete, so the conservative consumers take over.
// Fail-closed throughout — a parse error, an unavailable runtime, or
// unrecognised grammar never produces confident-wrong commands.

import type { Node, Tree } from "web-tree-sitter";
import { parseBash } from "./shellAstRuntime.js";
import { SHELLS, shellReadsStdin, unwrap, unquote } from "./shellAstWrappers.js";

export { unquote };

/** One program run by the command line, after wrappers are peeled off. */
export interface ShellInvocation {
  /** Program and arguments with shell quoting removed. */
  argv: string[];
  /** Directory changes in effect, oldest first, as written. */
  chdir: string[];
  /** An unquoted expansion stands as a whole argument and may add any words. */
  open: boolean;
}

export interface ShellWrite {
  /** Redirection target with shell quoting removed. */
  target: string;
  chdir: string[];
}

export interface ShellParse {
  /** Top-level simple commands, normalised text (single-spaced words). */
  segments: string[];
  /** Every command that may run: top-level, nested in substitutions, and the
   * program a wrapper (`sudo rm …`, `bash -c "rm …"`) would exec. Normalised
   * (quotes removed). Deny/ask rules match against these. */
  commands: string[];
  invocations: ShellInvocation[];
  /** Files written through redirection. */
  writes: ShellWrite[];
  /** Variables assigned for later commands (`X=1; …`, `export X=1`, `for X in …`). */
  assigned: string[];
  /** A substitution, a file-writing redirection, unbalanced input or any
   * structure outside the walked whitelist. */
  opaque: boolean;
  /** `commands` may be missing something that will run: a program chosen at
   * runtime, a script read from stdin, or source the grammar cannot parse.
   * Implies `opaque`. */
  unresolved: boolean;
}

interface Ctx {
  segments: string[];
  commands: Set<string>;
  invocations: ShellInvocation[];
  writes: ShellWrite[];
  assigned: Set<string>;
  chdir: string[];
  opaque: boolean;
  unresolved: boolean;
  /** UTF-8 bytes of the source currently being walked — continuation-gap
   * inspection needs byte-accurate positions, which is how tree-sitter
   * reports them. */
  srcBytes?: Uint8Array | undefined;
}

const MAX_DEPTH = 8;

function markUnresolved(ctx: Ctx): void {
  ctx.opaque = true;
  ctx.unresolved = true;
}

const PARSE_CACHE_MAX = 64;
const parseCache = new Map<string, ShellParse>();

/** Analyse a command line. One permission decision asks about the same text
 * many times, so results are cached and shared: treat them as immutable. */
export function parseShell(src: string): ShellParse {
  const cached = parseCache.get(src);
  if (cached) return cached;
  const parsed = analyse(src);
  // An unready runtime yields a degraded result that must not stick.
  if (parsed.invocations.length > 0) {
    if (parseCache.size >= PARSE_CACHE_MAX) parseCache.delete(parseCache.keys().next().value!);
    parseCache.set(src, parsed);
  }
  return parsed;
}

function analyse(src: string): ShellParse {
  const ctx: Ctx = {
    segments: [],
    commands: new Set(),
    invocations: [],
    writes: [],
    assigned: new Set(),
    chdir: [],
    opaque: false,
    unresolved: false,
  };
  parseIntoAst(src, ctx, 0, true);
  return {
    segments: ctx.segments,
    commands: [...ctx.commands],
    invocations: ctx.invocations,
    writes: ctx.writes,
    assigned: [...ctx.assigned],
    opaque: ctx.opaque,
    unresolved: ctx.unresolved,
  };
}

/** Run `body` in a child shell: its directory changes do not outlive it. */
function inChildShell(ctx: Ctx, body: () => void): void {
  const saved = ctx.chdir;
  body();
  ctx.chdir = saved;
}

function parseIntoAst(src: string, ctx: Ctx, depth: number, top: boolean): void {
  if (depth > MAX_DEPTH) {
    markUnresolved(ctx);
    return;
  }
  let tree: Tree;
  try {
    tree = parseBash(src);
  } catch {
    // Runtime not initialised or parser failure: no commands can be proven,
    // so the scan degrades to raw-text matching over the source itself.
    markUnresolved(ctx);
    ctx.commands.add(src);
    return;
  }
  if (tree.rootNode.hasError) markUnresolved(ctx);
  const savedBytes = ctx.srcBytes;
  ctx.srcBytes = new TextEncoder().encode(src);
  walk(tree.rootNode, ctx, depth, top, { pipeFed: false, stdinRedir: false });
  ctx.srcBytes = savedBytes;
}

// ---------------------------------------------------------------------------
// Structural walk
// ---------------------------------------------------------------------------

/** Named node types the walk understands. Anything else marks the parse
 * opaque — the whitelist is what makes extraction fail-closed: a grammar
 * addition (or adversarial construct reaching an unhandled production) can
 * never silently pass uninspected. */
const KNOWN_NODES = new Set([
  // structure
  "program",
  "list",
  "pipeline",
  "redirected_statement",
  "subshell",
  "compound_statement",
  "brace_group",
  "function_definition",
  "if_statement",
  "elif_clause",
  "else_clause",
  "while_statement",
  "until_statement",
  "do_group",
  "for_statement",
  "select_statement",
  "case_statement",
  "case_item",
  "negated_command",
  "declaration_command",
  "test_command",
  "unset_command",
  "c_style_for_statement",
  // command parts
  "command",
  "command_name",
  "variable_assignment",
  "variable_name",
  "word",
  "number",
  "string",
  "string_content",
  "raw_string",
  "concatenation",
  "special_variable_name",
  "subscript",
  "brace_expression",
  "simple_expansion",
  "expansion",
  "arithmetic_expansion",
  "ansi_c_string",
  "command_substitution",
  "process_substitution",
  // redirects
  "file_redirect",
  "heredoc_redirect",
  "heredoc_start",
  "heredoc_body",
  "heredoc_content",
  "heredoc_end",
  "file_descriptor",
  "herestring_redirect",
  "variable_assignments",
  // expressions inside tests/arithmetic (no executable content of their own,
  // but recursed for embedded substitutions)
  "unary_expression",
  "binary_expression",
  "ternary_expression",
  "test_operator",
  "parenthesized_expression",
  "postfix_expression",
  "unary_expression_bash",
  // literals & trivia
  "comment",
  "array",
  "regex",
  "extglob_pattern",
]);

interface FlowFacts {
  pipeFed: boolean;
  stdinRedir: boolean;
  /** Compact redirect raws attached by an enclosing redirected_statement
   * whose body is this single command — joined into the command text. */
  redirSuffix?: string[] | undefined;
}

function walk(node: Node, ctx: Ctx, depth: number, top: boolean, flow: FlowFacts): void {
  if (depth > MAX_DEPTH) {
    markUnresolved(ctx);
    return;
  }
  if (node.isNamed && !KNOWN_NODES.has(node.type)) {
    markUnresolved(ctx);
  }
  switch (node.type) {
    case "command": {
      extractCommand(node, ctx, depth, top, flow);
      // Fall through to the generic child walk: substitutions inside argument
      // words still need their inner commands extracted.
      break;
    }
    case "command_substitution":
    case "process_substitution": {
      // A substitution's output is runtime-determined; the inner commands are
      // extracted (they run!) but the outer command line cannot be fully seen
      // through — the exact contract the hand-written lexer implemented.
      ctx.opaque = true;
      inChildShell(ctx, () => {
        for (const child of node.children) {
          walk(child, ctx, depth + 1, false, {
            pipeFed: false,
            stdinRedir: false,
          });
        }
      });
      return;
    }
    case "subshell": {
      inChildShell(ctx, () => {
        for (const child of node.children) walk(child, ctx, depth, top, flow);
      });
      return;
    }
    case "variable_assignment": {
      const name = node.children.find((c) => c.type === "variable_name" || c.type === "subscript");
      ctx.assigned.add((name?.text ?? node.text.split("=", 1)[0]!).replace(/[[+].*$/, ""));
      break;
    }
    case "unset_command": {
      for (const c of node.children) if (c.type === "variable_name" || c.type === "word") ctx.assigned.add(c.text);
      break;
    }
    case "for_statement":
    case "select_statement": {
      const name = node.children.find((c) => c.type === "variable_name");
      if (name) ctx.assigned.add(name.text);
      break;
    }
    case "test_command": {
      // `[[ … ]]`/`[ … ]` are data-evaluating builtins, not executable
      // structure — but they are commands for rule matching (read-only
      // detection whitelists them), so the node's source text joins the
      // extraction as one command. Substitutions inside are still walked
      // by the generic child recursion below.
      const text = node.text.replace(/\s+/g, " ").trim();
      if (top) ctx.segments.push(text);
      ctx.commands.add(text);
      ctx.invocations.push({
        argv: text.split(" ").map(unquote),
        chdir: ctx.chdir,
        open: false,
      });
      break;
    }
    case "pipeline": {
      // Commands after the first are fed by the pipe — relevant when the
      // program is a shell reading commands from stdin.
      let first = true;
      for (const child of node.children) {
        if (child.isNamed) {
          const pipeFed = !first || flow.pipeFed;
          inChildShell(ctx, () =>
            walk(child, ctx, depth, top, {
              pipeFed,
              stdinRedir: flow.stdinRedir,
            }),
          );
          first = false;
        } else {
          walk(child, ctx, depth, top, flow);
        }
      }
      return;
    }
    case "redirected_statement": {
      analyzeRedirects(node, ctx, depth, top, flow);
      return;
    }
    default: {
      node.children.forEach((child, i) => {
        const visit = () => walk(child, ctx, depth, top, flow);
        if (node.children[i + 1]?.type === "&") inChildShell(ctx, visit);
        else visit();
      });
      return;
    }
  }
  for (const child of node.children) {
    if (node.type === "command" && child.type === "variable_assignment") {
      for (const part of child.children) walk(part, ctx, depth, top, flow);
      continue;
    }
    walk(child, ctx, depth, top, flow);
  }
}

/** Redirected statements wrap their body (command, pipeline, compound) with
 * redirect nodes. Writing redirects mark the parse opaque; stdin redirects
 * feed the shell-stdin opacity rule for the body commands. */
function analyzeRedirects(node: Node, ctx: Ctx, depth: number, top: boolean, flow: FlowFacts): void {
  let stdinRedir = flow.stdinRedir;
  const suffixRaws: string[] = [];
  const written: string[] = [];
  // Redirects nest: with both a heredoc and file redirects present, the
  // grammar puts the file_redirect inside the heredoc_redirect node.
  const redirectNodes: Node[] = [];
  const collectRedirects = (parent: Node): void => {
    for (const child of parent.children) {
      if (!REDIRECT_NODES.has(child.type)) continue;
      redirectNodes.push(child);
      collectRedirects(child);
    }
  };
  collectRedirects(node);
  for (const child of redirectNodes) {
    suffixRaws.push(redirectRaw(child));
    // Heredocs and herestrings feed the command's stdin by construction.
    if (child.type === "heredoc_redirect" || child.type === "herestring_redirect") {
      stdinRedir = true;
      continue;
    }
    const op = redirectOperator(child);
    const target = redirectTarget(child);
    if (op !== null && STDIN_REDIR_OPS.has(op)) stdinRedir = true;
    if (op !== null && target !== null && writesFile(op, target)) {
      ctx.opaque = true;
      written.push(target);
    }
  }
  // The wrapping redirects belong to the body's simple command when there is
  // exactly one — their compact raws join its text. Compound bodies get the
  // stdin fact (conservative) but no text suffix.
  const bodyCommands = node.children.filter((c) => !REDIRECT_NODES.has(c.type));
  const singleCommand = bodyCommands.length === 1 && bodyCommands[0]!.type === "command";
  // The grammar hangs `a && b > f` on the whole list, but the shell opens `f`
  // for `b` alone, after `a` has run.
  const afterBody = bodyCommands.some((c) => c.type === "list");
  const recordWrites = () => {
    for (const target of written) ctx.writes.push({ target, chdir: ctx.chdir });
  };
  if (!afterBody) recordWrites();
  for (const child of node.children) {
    if (REDIRECT_NODES.has(child.type)) {
      // Heredoc bodies are walked generically — the grammar has already parsed
      // any substitutions inside (and honours quoted-delimiter suppression).
      walk(child, ctx, depth, top, { pipeFed: false, stdinRedir: false });
    } else {
      walk(child, ctx, depth, top, {
        pipeFed: flow.pipeFed,
        stdinRedir,
        redirSuffix: singleCommand ? suffixRaws : undefined,
      });
    }
  }
  if (afterBody) recordWrites();
}

/** The redirection operator token of a file_redirect (`>`, `>>`, `>&`, …). */
function redirectOperator(node: Node): string | null {
  for (const child of node.children) {
    if (!child.isNamed && REDIR_OPS_SET.has(child.type)) return child.type;
  }
  return null;
}

/** The redirect target with shell quoting removed (best-effort; expansions
 * kept verbatim), or null when absent. */
function redirectTarget(node: Node): string | null {
  for (const child of node.children) {
    if (child.type === "word" || child.type === "number" || child.type === "string" || child.type === "raw_string" || child.type === "concatenation") {
      return unquote(child.text);
    }
  }
  return null;
}

/** Redirection operators that connect the command's stdin to something. */
const STDIN_REDIR_OPS = new Set(["<", "<<", "<<-", "<<<", "<&", "<>"]);

const REDIR_OPS_SET = new Set([">", ">>", "<", "<<", "<<-", "<<<", ">&", "<&", "&>", "&>>", ">|", "<>"]);

/** Output-redirect targets that do not write a file. */
const HARMLESS_TARGET = /^(?:\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)|-|\d+)$/;

function writesFile(op: string, target: string): boolean {
  if (op === "<" || op === "<&" || op === "<<<") return false;
  if (op === "<>") return true;
  return !HARMLESS_TARGET.test(target);
}

// ---------------------------------------------------------------------------
// Simple commands
// ---------------------------------------------------------------------------

/** Word-ish node types that form a command's name and arguments, in source
 * order. Their `text` is the raw source slice — quoting included — matching
 * what the hand-written lexer produced; unquote runs later, in expansion. */
const WORDISH = new Set([
  "word",
  "number",
  "string",
  "raw_string",
  "concatenation",
  "ansi_c_string",
  "simple_expansion",
  "expansion",
  "arithmetic_expansion",
  "command_substitution",
  "process_substitution",
]);

/** Reconstruct the compact redirect token (`2>/dev/null` as `2>/dev/null`,
 * heredoc as `<<EOF`) the way the hand-written lexer produced it: fd, operator
 * and target concatenated without spaces, heredoc bodies excluded. */
function redirectRaw(node: Node): string {
  if (node.type === "heredoc_redirect") {
    let op = "<<";
    let delim = "";
    for (const child of node.children) {
      if (!child.isNamed && (child.type === "<<" || child.type === "<<-")) op = child.type;
      if (child.type === "heredoc_start") delim = child.text;
    }
    return op + delim;
  }
  if (node.type === "herestring_redirect") {
    let target = "";
    for (const child of node.children) {
      if (child.isNamed && child.type !== "<<<") target = child.text;
    }
    return `<<<${target}`;
  }
  let fd = "";
  let op = "";
  let target = "";
  for (const child of node.children) {
    if (child.type === "file_descriptor") fd = child.text;
    else if (!child.isNamed && REDIR_OPS_SET.has(child.type)) op = child.type;
    else if (child.isNamed && (WORDISH.has(child.type) || child.type === "word" || child.type === "number")) target = child.text;
  }
  return fd + op + target;
}

interface RedirectFacts {
  raws: string[];
  stdinRedir: boolean;
}

/** Redirect facts for a redirect node's contribution to one simple command. */
function redirectFacts(nodes: Node[], ctx: Ctx): RedirectFacts {
  const raws: string[] = [];
  let stdinRedir = false;
  for (const node of nodes) {
    raws.push(redirectRaw(node));
    if (node.type === "heredoc_redirect" || node.type === "herestring_redirect") {
      stdinRedir = true;
      continue;
    }
    const op = redirectOperator(node);
    const target = redirectTarget(node);
    if (op !== null && STDIN_REDIR_OPS.has(op)) stdinRedir = true;
    if (op !== null && target !== null && writesFile(op, target)) {
      ctx.opaque = true;
      ctx.writes.push({ target, chdir: ctx.chdir });
    }
  }
  return { raws, stdinRedir };
}

const REDIRECT_NODES = new Set(["file_redirect", "heredoc_redirect", "herestring_redirect"]);

function extractCommand(node: Node, ctx: Ctx, depth: number, top: boolean, flow: FlowFacts): void {
  // Bash removes backslash-newline before tokenisation, so `r\`+newline+`m`
  // is the single word `rm`. The grammar does not implement that join — it
  // ends the word at the continuation — so word positions separated by
  // exactly backslash+newline in the source are merged back into one logical
  // word here. The join is reconstructed textually (the gap is known to be
  // exactly those two bytes), so multibyte source content cannot disturb it.
  // Redirect nodes interleave with words in source order; their compact raw
  // forms join the command text (not the argv), matching what the permission
  // pipeline has always matched against.
  const parts: string[] = [];
  const wordArgv: string[] = [];
  const redirNodes: Node[] = [];
  let lastWasWord = false;
  let lastEnd = 0;
  const pushWord = (raw: string, start: number, end: number): void => {
    if (lastWasWord && ctx.srcBytes) {
      const gap = ctx.srcBytes.subarray(lastEnd, start);
      const lfContinuation = gap.length === 2 && gap[0] === 0x5c && gap[1] === 0x0a;
      const crlfContinuation = gap.length === 3 && gap[0] === 0x5c && gap[1] === 0x0d && gap[2] === 0x0a;
      if (lfContinuation || crlfContinuation) {
        // The continuation bytes are left out entirely — bash removes them
        // before tokenisation, so they were never part of the word.
        parts[parts.length - 1] += raw;
        wordArgv[wordArgv.length - 1] += raw;
        lastEnd = end;
        return;
      }
    }
    parts.push(raw);
    wordArgv.push(raw);
    lastWasWord = true;
    lastEnd = end;
  };
  for (const child of node.children) {
    if (child.type === "variable_assignment" || child.type === "command_name" || WORDISH.has(child.type)) {
      pushWord(child.text, child.startIndex, child.endIndex);
    } else if (REDIRECT_NODES.has(child.type)) {
      redirNodes.push(child);
      parts.push(redirectRaw(child));
      lastWasWord = false;
    }
  }
  if (wordArgv.length === 0) return;
  const facts = redirectFacts(redirNodes, ctx);
  const stdinRedir = flow.stdinRedir || facts.stdinRedir;
  if (flow.redirSuffix) parts.push(...flow.redirSuffix);
  const text = parts.join(" ");
  if (top) ctx.segments.push(text);
  ctx.commands.add(text);
  expandCommand(wordArgv, ctx, depth, flow.pipeFed, stdinRedir);
}

/** Add the normalised command and whatever program it execs to `ctx.commands`. */
function expandCommand(rawArgv: string[], ctx: Ctx, depth: number, pipeFed: boolean, stdinRedir: boolean, placeholder?: string): void {
  let argv = rawArgv.map(unquote);
  const open = rawArgv.some((w) => /^[$`]/.test(w) && !w.startsWith("$'"));
  let chdir = ctx.chdir;
  // Set below xargs and friends, which append words read at runtime.
  let appended = false;
  for (let guard = 0; guard < 16; guard++) {
    // Assignment prefix: `FOO=1 cmd`.
    let a = 0;
    while (a < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[a]!)) a++;
    argv = argv.slice(a);
    if (argv.length === 0) return;
    const prog = argv[0]!;
    const base = prog.slice(prog.lastIndexOf("/") + 1);
    const args = argv.slice(1);
    if ((pipeFed || stdinRedir) && readsScriptFromStdin(argv)) {
      // `echo payload | sh`, `bash <<< 'rm x'`, `sh < script` — the shell's
      // commands arrive on stdin, outside the analysed text.
      markUnresolved(ctx);
    }
    if (isRuntimeProgram(prog) || (placeholder && prog.includes(placeholder))) markUnresolved(ctx);
    if (runsStreamedScript(base, args)) markUnresolved(ctx);
    ctx.commands.add(argv.join(" "));
    ctx.invocations.push({ argv, chdir, open });
    if (base !== prog && base) {
      argv = [base, ...args];
      ctx.commands.add(argv.join(" "));
    }
    if (base === "cd" || base === "pushd" || base === "chdir") {
      const target = args.find((a) => a === "-" || !/^-(?:-|[A-Za-z@]+)$/.test(a)) ?? "~";
      ctx.chdir = target === "-" ? ctx.chdir.slice(0, -1) : [...ctx.chdir, target];
      return;
    }
    if (base === "popd") {
      ctx.chdir = ctx.chdir.slice(0, -1);
      return;
    }
    if (base === "coproc") {
      // coproc is a shell keyword the grammar parses as a plain command word;
      // its optional leading NAME makes the program position ambiguous, so
      // the invocation is unresolved while the payload argv is still scanned.
      markUnresolved(ctx);
      argv = args;
      continue;
    }
    if (base === "git") {
      const git = afterGitGlobals(args);
      const dirs = [...chdir, ...git.chdir];
      if (git.rest.length !== args.length) {
        ctx.commands.add(["git", ...git.rest].join(" "));
        ctx.invocations.push({ argv: ["git", ...git.rest], chdir: dirs, open });
      }
      for (const run of gitExecs(git.rest)) runNested(run, ctx, depth, dirs);
      return;
    }
    if (base === "find" || base === "fd" || base === "fdfind") {
      for (const run of execActions(args, base === "find" ? FIND_EXEC : FD_EXEC)) {
        runNested(run, ctx, depth, chdir, "{}");
      }
      return;
    }
    const inner = unwrap(base, args);
    if (inner === null) return;
    if (inner.chdir !== undefined) chdir = [...chdir, inner.chdir];
    placeholder ??= inner.placeholder;
    if (inner.run.length === 0) {
      // The wrapper falls back to a shell on stdin, or takes the program
      // from words appended at runtime.
      if (appended || base === "parallel" || ((pipeFed || stdinRedir) && base !== "xargs")) markUnresolved(ctx);
      return;
    }
    if (inner.alternate) runNested(inner.alternate, ctx, depth, chdir, placeholder);
    if (typeof inner.run === "string") {
      if (placeholder && inner.run.includes(placeholder)) markUnresolved(ctx);
      runNested(inner.run, ctx, depth, chdir);
      return;
    }
    appended ||= base === "xargs";
    argv = inner.run;
  }
  markUnresolved(ctx);
}

/** Analyse a command or script started by another program, in its own process. */
function runNested(run: string[] | string, ctx: Ctx, depth: number, chdir: string[], placeholder?: string): void {
  if (depth >= MAX_DEPTH) {
    markUnresolved(ctx);
    return;
  }
  inChildShell(ctx, () => {
    ctx.chdir = chdir;
    if (typeof run === "string") parseIntoAst(run, ctx, depth + 1, false);
    // Words were unquoted by the caller; quote them so they are not unquoted
    // twice, but leave bare expansions recognisable.
    else
      expandCommand(
        run.map((w) => (/^\$[\w{]/.test(w) ? w : quote(w))),
        ctx,
        depth + 1,
        false,
        false,
        placeholder,
      );
  });
}

function quote(word: string): string {
  return `'${word.replace(/'/g, "'\\''")}'`;
}

/** The executable is picked by an expansion, glob or brace at runtime, so no
 * static rule can name it. A `$HOME` prefix is fixed for the session. */
function isRuntimeProgram(prog: string): boolean {
  if (prog === "[" || prog === "[[" || prog === "{" || prog === "}") return false;
  const name = prog.replace(/^(?:\$HOME|\$\{HOME\})(?=\/)/, "");
  return /[$`*?[\]]/.test(name) || /\{.*,.*\}/.test(name) || name.startsWith("=");
}

/** A shell invoked with neither `-c` nor a script file. */
export function readsScriptFromStdin(argv: readonly string[]): boolean {
  const prog = argv[0] ?? "";
  return SHELLS.has(prog.slice(prog.lastIndexOf("/") + 1)) && shellReadsStdin(argv.slice(1));
}

/** A script handed over as a process substitution or stdin device. */
function runsStreamedScript(prog: string, args: string[]): boolean {
  if (prog !== "source" && prog !== "." && !SHELLS.has(prog)) return false;
  return args.some((a) => /^(?:<\(|\/dev\/(?:stdin|fd\/))/.test(a));
}

const FIND_EXEC = /^-(?:exec|execdir|ok|okdir)$/;
const FD_EXEC = /^(?:-[xX]|--exec(?:-batch)?)$/;

/** Commands `find -exec … ;` and `fd -x …` run for each match. */
function execActions(args: string[], option: RegExp): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    if (!option.test(args[i]!)) continue;
    const start = i + 1;
    while (++i < args.length && args[i] !== ";" && args[i] !== "+") {
      /* consume the action */
    }
    if (start < i) out.push(args.slice(start, i));
  }
  return out;
}

const GIT_GLOBAL_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source"]);

function afterGitGlobals(args: string[]): { rest: string[]; chdir: string[] } {
  const chdir: string[] = [];
  let k = 0;
  while (k < args.length && args[k]!.startsWith("-")) {
    if (args[k] === "-C" && args[k + 1] !== undefined) chdir.push(args[k + 1]!);
    k += GIT_GLOBAL_VALUE_OPTS.has(args[k]!) ? 2 : 1;
  }
  return { rest: args.slice(k), chdir };
}

/** Commands git subcommands run on the caller's behalf. */
function gitExecs(args: string[]): Array<string[] | string> {
  const [sub, ...rest] = args;
  if (sub === "bisect" && rest[0] === "run") return [rest.slice(1)];
  if (sub === "submodule" && rest.includes("foreach")) {
    return [
      rest
        .slice(rest.indexOf("foreach") + 1)
        .filter((a) => a !== "--recursive")
        .join(" "),
    ];
  }
  if (sub !== "rebase") return [];
  return rest.flatMap((a, i) => {
    if (a === "-x" || a === "--exec") return rest[i + 1] ? [rest[i + 1]!] : [];
    const inline = /^(?:-x|--exec=)(.+)$/s.exec(a);
    return inline ? [inline[1]!] : [];
  });
}
