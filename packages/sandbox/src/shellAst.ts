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

export interface ShellParse {
  /** Top-level simple commands, normalised text (single-spaced words). */
  segments: string[];
  /** Every command that may run: top-level, nested in substitutions, and the
   * program a wrapper (`sudo rm …`, `bash -c "rm …"`) would exec. Normalised
   * (quotes removed). Deny/ask rules match against these. */
  commands: string[];
  /** A substitution, a file-writing redirection, unbalanced input or any
   * structure outside the walked whitelist. */
  opaque: boolean;
}

interface Ctx {
  segments: string[];
  commands: Set<string>;
  opaque: boolean;
  /** UTF-8 bytes of the source currently being walked — continuation-gap
   * inspection needs byte-accurate positions, which is how tree-sitter
   * reports them. */
  srcBytes?: Uint8Array;
}

const MAX_DEPTH = 8;

export function parseShell(src: string): ShellParse {
  const ctx: Ctx = { segments: [], commands: new Set(), opaque: false };
  parseIntoAst(src, ctx, 0, true);
  return { segments: ctx.segments, commands: [...ctx.commands], opaque: ctx.opaque };
}

function parseIntoAst(src: string, ctx: Ctx, depth: number, top: boolean): void {
  if (depth > MAX_DEPTH) {
    ctx.opaque = true;
    return;
  }
  let tree: Tree;
  try {
    tree = parseBash(src);
  } catch {
    // Runtime not initialised or parser failure: no commands can be proven,
    // so the scan degrades to raw-text matching over the source itself.
    ctx.opaque = true;
    ctx.commands.add(src);
    return;
  }
  if (tree.rootNode.hasError) ctx.opaque = true;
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
  "program", "list", "pipeline", "redirected_statement", "subshell",
  "compound_statement", "brace_group", "function_definition",
  "if_statement", "elif_clause", "else_clause", "while_statement", "until_statement",
  "do_group", "for_statement", "select_statement", "case_statement", "case_item",
  "negated_command", "declaration_command", "test_command",
  // command parts
  "command", "command_name", "variable_assignment", "variable_name",
  "word", "number", "string", "string_content", "raw_string", "concatenation",
  "simple_expansion", "expansion", "arithmetic_expansion", "ansi_c_string",
  "command_substitution", "process_substitution",
  // redirects
  "file_redirect", "heredoc_redirect", "heredoc_start", "heredoc_body",
  "heredoc_content", "heredoc_end", "file_descriptor", "herestring_redirect",
  "variable_assignments",
  // expressions inside tests/arithmetic (no executable content of their own,
  // but recursed for embedded substitutions)
  "unary_expression", "binary_expression", "ternary_expression", "test_operator",
  "parenthesized_expression", "postfix_expression", "unary_expression_bash",
  // literals & trivia
  "comment", "array", "regex", "extglob_pattern",
]);

interface FlowFacts {
  pipeFed: boolean;
  stdinRedir: boolean;
  /** Compact redirect raws attached by an enclosing redirected_statement
   * whose body is this single command — joined into the command text. */
  redirSuffix?: string[];
}

function walk(node: Node, ctx: Ctx, depth: number, top: boolean, flow: FlowFacts): void {
  if (depth > MAX_DEPTH) {
    ctx.opaque = true;
    return;
  }
  if (node.isNamed && !KNOWN_NODES.has(node.type)) {
    ctx.opaque = true;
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
      for (const child of node.children) {
        walk(child, ctx, depth + 1, false, { pipeFed: false, stdinRedir: false });
      }
      return;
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
      break;
    }
    case "pipeline": {
      // Commands after the first are fed by the pipe — relevant when the
      // program is a shell reading commands from stdin.
      let first = true;
      for (const child of node.children) {
        if (child.type === "command" || child.type === "redirected_statement" || child.type === "subshell" || child.type === "negated_command") {
          walk(child, ctx, depth, top, { pipeFed: !first || flow.pipeFed, stdinRedir: flow.stdinRedir });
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
      for (const child of node.children) {
        walk(child, ctx, depth, top, flow);
      }
      return;
    }
  }
  for (const child of node.children) {
    walk(child, ctx, depth, top, flow);
  }
}

/** Redirected statements wrap their body (command, pipeline, compound) with
 * redirect nodes. Writing redirects mark the parse opaque; stdin redirects
 * feed the shell-stdin opacity rule for the body commands. */
function analyzeRedirects(node: Node, ctx: Ctx, depth: number, top: boolean, flow: FlowFacts): void {
  let stdinRedir = flow.stdinRedir;
  const suffixRaws: string[] = [];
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
    if (op !== null && target !== null && writesFile(op, target)) ctx.opaque = true;
  }
  // The wrapping redirects belong to the body's simple command when there is
  // exactly one — their compact raws join its text the way the flat token
  // stream used to. Compound bodies get the stdin fact (conservative) but no
  // text suffix, matching the historical stream semantics.
  const bodyCommands = node.children.filter((c) => !REDIRECT_NODES.has(c.type));
  const singleCommand = bodyCommands.length === 1 && bodyCommands[0]!.type === "command";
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

const REDIR_OPS_SET = new Set([
  ">", ">>", "<", "<<", "<<-", "<<<", ">&", "<&", "&>", "&>>", ">|", "<>",
]);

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
  "word", "number", "string", "raw_string", "concatenation", "ansi_c_string",
  "simple_expansion", "expansion", "arithmetic_expansion",
  "command_substitution", "process_substitution",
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
    return "<<<" + target;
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
    if (op !== null && target !== null && writesFile(op, target)) ctx.opaque = true;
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
      if (gap.length === 2 && gap[0] === 0x5c && gap[1] === 0x0a) {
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
function expandCommand(rawArgv: string[], ctx: Ctx, depth: number, pipeFed: boolean, stdinRedir: boolean): void {
  let argv = rawArgv.map(unquote);
  for (let guard = 0; guard < 16 && argv.length > 0; guard++) {
    // Assignment prefix: `FOO=1 cmd`.
    let a = 0;
    while (a < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[a]!)) a++;
    argv = argv.slice(a);
    if (argv.length === 0) return;
    const prog = argv[0]!;
    const shellName = prog.includes("/") ? prog.slice(prog.lastIndexOf("/") + 1) : prog;
    if ((pipeFed || stdinRedir) && SHELLS.has(shellName) && shellReadsStdin(argv.slice(1))) {
      // `echo payload | sh`, `bash <<< 'rm x'`, `sh < script` — the shell's
      // commands arrive on stdin, outside the analysed text.
      ctx.opaque = true;
    }
    // Expansions survive unquote verbatim; one in program position means the
    // executable is chosen at runtime (`${c} x`, `$shell -c …`) and no static
    // rule can match it honestly.
    if (/[$`]/.test(prog)) ctx.opaque = true;
    ctx.commands.add(argv.join(" "));
    const base = prog.includes("/") ? prog.slice(prog.lastIndexOf("/") + 1) : prog;
    if (base !== prog && base) {
      argv = [base, ...argv.slice(1)];
      ctx.commands.add(argv.join(" "));
    }
    if (base === "coproc") {
      // coproc is a shell keyword the grammar parses as a plain command word;
      // its optional leading NAME makes the program position ambiguous, so
      // the invocation is opaque while the payload argv is still scanned.
      ctx.opaque = true;
      argv = argv.slice(1);
      continue;
    }
    const inner = unwrap(base, argv.slice(1));
    if (inner === null) return;
    if (typeof inner === "string") {
      parseIntoAst(inner, ctx, depth + 1, false);
      return;
    }
    argv = inner;
  }
}

/** Options taking a separate value, per wrapper. */
const WRAPPER_VALUE_OPTS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-r", "-t", "-U", "-D", "-R", "-T"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "-C", "--unset", "--chdir"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "-n", "-p", "-P", "-u"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  xargs: new Set(["-I", "-L", "-n", "-P", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file"]),
  exec: new Set(["-a"]),
  watch: new Set(["-n", "-d", "--interval"]),
  chrt: new Set([]),
  caffeinate: new Set(["-t", "-w"]),
};

const PLAIN_WRAPPERS = new Set(["command", "builtin", "nohup", "time", "unbuffer", "noglob"]);

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);

/** Shell flags that consume the next argv as their value. */
const SHELL_VALUE_FLAGS = new Set(["-o", "+o", "--rcfile", "--init-file", "--inputrc"]);

/**
 * Whether a shell invocation reads its commands from stdin: no `-c` payload,
 * no script-file operand, or an explicit `-s`. Approximate by design — a
 * misread operand means more opacity, never less.
 */
function shellReadsStdin(args: string[]): boolean {
  let operand = false;
  let forced = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a === "--") {
      operand = k + 1 < args.length;
      break;
    }
    if (a === "-s" || a === "-si" || a === "-is") forced = true;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) return false;
    if (SHELL_VALUE_FLAGS.has(a)) {
      k++;
      continue;
    }
    if (!a.startsWith("-") && !a.startsWith("+")) {
      operand = true;
      break;
    }
  }
  return forced || !operand;
}

/**
 * For a wrapper invocation, the argv it execs (array), a script string it
 * evaluates (string), or null when `prog` is not a wrapper.
 */
function unwrap(prog: string, args: string[]): string[] | string | null {
  if (prog === "eval") return args.join(" ");
  if (SHELLS.has(prog)) {
    for (let k = 0; k < args.length; k++) {
      const a = args[k]!;
      if (a === "--") break;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) return args[k + 1] ?? "";
      if (!a.startsWith("-") && !a.startsWith("+")) break;
    }
    return null;
  }
  if (PLAIN_WRAPPERS.has(prog)) {
    let k = 0;
    while (k < args.length && args[k]!.startsWith("-")) k++;
    return args.slice(k);
  }
  const valueOpts = WRAPPER_VALUE_OPTS[prog];
  if (!valueOpts) return null;
  let k = 0;
  while (k < args.length) {
    const a = args[k]!;
    if (a === "--") {
      k++;
      break;
    }
    if (prog === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
      k++;
      continue;
    }
    if (prog === "env" && (a === "-S" || a === "--split-string")) return args.slice(k + 1).join(" ");
    if (!a.startsWith("-") || a === "-") break;
    if (prog === "nice" && /^-\d+$/.test(a)) {
      k++;
      continue;
    }
    k += valueOpts.has(a) ? 2 : 1;
  }
  // timeout's first operand is the duration.
  if (prog === "timeout" && k < args.length) k++;
  return args.slice(k);
}

const ANSI_C_ESCAPES: Record<string, string> = {
  a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
  "\\": "\\", "'": "'", '"': '"', "?": "?",
};

/** Remove shell quoting from one word (best-effort; expansions kept verbatim). */
export function unquote(w: string): string {
  let out = "";
  for (let i = 0; i < w.length; i++) {
    const c = w[i]!;
    if (c === "\\") {
      if (w[i + 1] === "\n") {
        i++; // line continuation joins without contributing a character; the loop step consumes the newline
        continue;
      }
      if (i + 1 < w.length) out += w[++i];
      continue;
    }
    if (c === "$" && w[i + 1] === "'") {
      // ANSI-C quoting: `\xHH`/`\nnn` escapes can assemble any byte, so the
      // escapes must be decoded — `$'\x72\x6d'` is the program `rm`.
      let j = i + 2;
      while (j < w.length && w[j] !== "'") {
        if (w[j] === "\\" && j + 1 < w.length) {
          j++;
          const e = w[j]!;
          const simple = ANSI_C_ESCAPES[e];
          if (simple !== undefined) {
            out += simple;
            j++;
          } else if (e === "x") {
            const hex = w.slice(j + 1, j + 3).match(/^[0-9A-Fa-f]{1,2}/);
            if (hex) {
              out += String.fromCharCode(parseInt(hex[0], 16));
              j += 1 + hex[0].length;
            } else j++;
          } else if (e >= "0" && e <= "7") {
            const oct = w.slice(j, j + 3).match(/^[0-7]{1,3}/);
            out += String.fromCharCode(parseInt(oct![0], 8) & 0xff);
            j += oct![0].length;
          } else {
            out += e;
            j++;
          }
        } else {
          out += w[j];
          j++;
        }
      }
      i = j;
      continue;
    }
    if (c === "'") {
      const end = w.indexOf("'", i + 1);
      if (end === -1) {
        out += w.slice(i + 1);
        break;
      }
      out += w.slice(i + 1, end);
      i = end;
      continue;
    }
    if (c === '"') {
      // Double quotes protect everything except expansions, which are kept
      // verbatim either way — so the characters pass through unchanged.
      continue;
    }
    out += c;
  }
  return out;
}
