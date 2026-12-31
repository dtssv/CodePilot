// Shell command structure for permission decisions.
//
// Splits a command into the simple commands it runs so permission rules and the
// read-only allowlist apply to each one, and flags constructs whose effect
// cannot be judged from the text (command substitution, redirection writes).

import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseShell, type ShellParse } from "@codepilot/sandbox/shellParse.js";

/**
 * `segments`: top-level simple commands (allow rules must cover each one).
 * `commands`: everything that may run, nested and unwrapped (deny/ask match these).
 * `opaque`: a substitution, a file-writing redirection or unbalanced quoting.
 */
export type ParsedCommand = ShellParse;

export function parseCommand(command: string): ParsedCommand {
  return parseShell(command);
}

/** Working directory a bash invocation actually uses for relative paths. */
export function effectiveBashCwd(input: unknown, sessionCwd: string): string {
  if (!input || typeof input !== "object") return sessionCwd;
  const cwd = (input as Record<string, unknown>).cwd;
  return typeof cwd === "string" && cwd.length > 0 ? resolve(sessionCwd, cwd) : sessionCwd;
}

/**
 * File paths a command writes to via output redirection (`>`, `>>`, `&>`, `n>`).
 * Harmless targets (`/dev/null`, fd duplication) and substitution redirects are
 * skipped; quotes stripped. Best-effort — variable/substitution paths unresolvable.
 */
export function extractRedirectWriteTargets(command: string): string[] {
  const targets: string[] = [];
  // Match an optional leading fd, the redirect operator, optional whitespace,
  // then the target token (a quoted string or a run of non-space, non-operator
  // characters). `&>`/`&>>` and plain `>`/`>>` both write a file.
  const re = /(?:^|[\s;&|(])(?:\d*&?)?>{1,2}\s*('[^']*'|"[^"]*"|[^\s;&|<>()]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) !== null) {
    let raw = m[1]!;
    raw = raw.replace(/^(['"])([\s\S]*)\1$/, "$2").trim();
    if (raw.length === 0) continue;
    // Skip the harmless sinks and fd duplication (`>&1`, `2>&1` — captured as
    // a bare digit here) / `/dev/null` / `/dev/stdout` style device writes.
    if (/^\d+$/.test(raw)) continue;
    if (/^\/dev\/(null|stdout|stderr|fd\/\d+)$/.test(raw)) continue;
    // A target containing an unexpanded variable or substitution is not a
    // resolvable literal path — don't guess.
    if (/[$`]/.test(raw)) continue;
    targets.push(raw);
  }
  return targets;
}

/** Programs that only read state, whatever their arguments. Anything whose
 * arguments can make it write, execute or change system state belongs in
 * {@link ARG_CHECKED_PROGRAMS} instead. */
const READ_ONLY_PROGRAMS = new Set([
  "cat",
  "head",
  "tail",
  "wc",
  "nl",
  "ls",
  "pwd",
  "cd",
  "echo",
  "grep",
  "egrep",
  "fgrep",
  "which",
  "type",
  "whoami",
  "id",
  "stat",
  "du",
  "df",
  "cut",
  "tr",
  "column",
  "comm",
  "diff",
  "cmp",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "uname",
  "uptime",
  "true",
  "false",
  "test",
  "[",
  "[[",
  "jq",
  "md5",
  "md5sum",
  "shasum",
  "sha1sum",
  "sha256sum",
  "ps",
]);

/** Programs that are read-only only for the argument shapes accepted by
 * {@link isArgCheckedReadOnly}; any other shape is not read-only (ask). */
const ARG_CHECKED_PROGRAMS = new Set(["find", "fd", "sort", "tree", "sed", "rg", "date", "hostname", "uniq", "less", "file", "ag", "lsof", "printf"]);

const GIT_READ_ONLY = new Set([
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "describe",
  "shortlog",
  "cat-file",
  "grep",
  "merge-base",
  "rev-list",
  "name-rev",
]);

function words(segment: string): string[] {
  return segment.match(/'[^']*'|"(?:\\.|[^"\\])*"|\S+/g) ?? [];
}

function unquote(w: string): string {
  return w.replace(/^(['"])([\s\S]*)\1$/, "$2");
}

/** An unquoted redirection word (`<f`, `2>&1`, `>>`, `<<EOF`, `&>f`). */
const REDIRECT_WORD = /^(?:\d+|&)?[<>]/;
/** A bare redirection operator whose target is the next word. */
const REDIRECT_OPERATOR = /^(?:\d+|&)?(?:<<<|<<-?|<>|<&|>&|>>|>\||<|>)$/;

/** Unquoted argv of one raw segment, without its redirections (output
 * redirections already make the command opaque; input ones are not args). */
function segmentArgv(segment: string): string[] {
  const raw = words(segment);
  const argv: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i]!;
    if (REDIRECT_WORD.test(w)) {
      if (REDIRECT_OPERATOR.test(w)) i++;
      continue;
    }
    argv.push(unquote(w));
  }
  return argv;
}

/** `arg` is `full` or an abbreviation of it (getopt_long / git parse-options
 * accept any unambiguous prefix), optionally with `=value`. */
function isLongOptionPrefix(arg: string, full: string, minLength: number): boolean {
  if (!arg.startsWith("--")) return false;
  const name = arg.split("=", 1)[0]!;
  return name.length >= minLength && full.startsWith(name);
}

/** A bundled short-option word (`-uo`, `-oout.txt`) containing `flag`. */
function shortClusterHas(arg: string, flag: string): boolean {
  return arg.length > 1 && arg[0] === "-" && arg[1] !== "-" && arg.slice(1).includes(flag);
}

/** Argument-level read-only check for {@link ARG_CHECKED_PROGRAMS}. */
function isArgCheckedReadOnly(prog: string, args: string[]): boolean {
  switch (prog) {
    case "find":
      return !args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(a));
    case "fd":
      return !args.some((a) => a === "-x" || a === "-X" || a.startsWith("--exec"));
    case "sort":
    case "tree":
      // `-o FILE` / `-oFILE` / `-uo FILE` write FILE; GNU sort runs
      // `--compress-program=PROG` (`--co` abbreviates it, `--o` abbreviates --output).
      return !args.some(
        (a) =>
          shortClusterHas(a, "o") ||
          // `tree -R` writes an index file into each directory it re-runs in.
          (prog === "tree" && shortClusterHas(a, "R")) ||
          isLongOptionPrefix(a, "--output", 3) ||
          isLongOptionPrefix(a, "--compress-program", 4),
      );
    case "sed":
      // Only the `sed -n '<range>p' [file…]` read idiom: exactly those two
      // leading arguments and no further option (sed scripts can write with `w`
      // or execute with `e`, `-e`/`-f` add scripts, -i edits in place).
      return args[0] === "-n" && /^[\d,$]+p$/.test(args[1] ?? "") && args.slice(2).every((a) => !a.startsWith("-"));
    case "rg":
      return !args.some((a) => /^--(?:pre|hostname-bin)(?:=|$)/.test(a));
    case "ag":
      return !args.some((a) => isLongOptionPrefix(a, "--pager", 4));
    case "less":
      // Display toggles only: other options log to a file or run commands.
      return args.every((a) => !/^[-+]/.test(a) || /^-(?:[NSRFXEin]+|\d+)$/.test(a));
    case "file":
      return !args.some((a) => shortClusterHas(a, "C") || isLongOptionPrefix(a, "--compile", 4));
    case "lsof":
      // `-D` builds or deletes the device cache file.
      return !args.some((a) => shortClusterHas(a, "D"));
    case "printf":
      return !args[0]?.startsWith("-v");
    case "date":
    case "hostname":
      // With arguments these can set the clock / hostname.
      return args.length === 0;
    case "uniq": {
      // `uniq IN OUT` writes OUT: allow at most one file operand.
      let operands = 0;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-f" || a === "-s" || a === "-w") i++;
        else if (a === "-" || !a.startsWith("-")) operands++;
      }
      return operands <= 1;
    }
    default:
      // An ARG_CHECKED program without a rule above is not read-only.
      return false;
  }
}

/** Global git options that neither run a program nor redirect configuration.
 * `-c`, `--git-dir`, `--exec-path` and the rest can do either. */
const GIT_INERT_GLOBAL_FLAGS = new Set(["--no-pager", "-P", "--no-optional-locks", "--literal-pathspecs"]);

function afterInertGitGlobals(argv: string[]): string[] {
  let i = 0;
  while (i < argv.length) {
    if (argv[i] === "-C") i += 2;
    else if (GIT_INERT_GLOBAL_FLAGS.has(argv[i]!)) i++;
    else break;
  }
  return argv.slice(i);
}

/** `git [global…] <sub> …` read-only check. */
function isReadOnlyGit(argv: string[]): boolean {
  const args = afterInertGitGlobals(argv);
  const sub = args[0];
  if (!sub) return false;
  const rest = args.slice(1);
  const writesOrExecs = (a: string) => a.startsWith("--output") || isLongOptionPrefix(a, "--output", 4) || isLongOptionPrefix(a, "--ext-diff", 5);
  if (rest.some(writesOrExecs)) return false;
  if (sub === "reflog") {
    return rest[0] === undefined || rest[0].startsWith("-") || /^(?:show|list|exists)$/.test(rest[0]);
  }
  if (GIT_READ_ONLY.has(sub)) {
    // `git grep -O<cmd>` / `--open-files-in-pager=<cmd>` runs <cmd> on the matches.
    if (sub === "grep" && rest.some((a) => shortClusterHas(a, "O") || isLongOptionPrefix(a, "--open-files-in-pager", 4))) {
      return false;
    }
    return true;
  }
  if (sub === "branch") {
    // Listing flags only. `--merged` / `--no-merged` / `--contains` take an
    // optional commit (defaults to HEAD) as a separate word or `--flag=commit`;
    // a bare word not consumed as such a value would be a branch name to create.
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (/^(-a|-r|-v|-vv|--all|--list|--show-current|--remotes)$/.test(a)) continue;
      if (/^(--merged|--no-merged|--contains)=./.test(a)) continue;
      if (/^(--merged|--no-merged|--contains)$/.test(a)) {
        if (rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("-")) i++;
        continue;
      }
      return false;
    }
    return true;
  }
  if (sub === "remote") {
    // Only listing: `git remote [-v]`, `git remote show …`, `git remote get-url …`.
    const ops = rest[0] === "-v" || rest[0] === "--verbose" ? rest.slice(1) : rest;
    if (ops.length === 0) return true;
    if (ops[0] !== "show" && ops[0] !== "get-url") return false;
    return ops.slice(1).every((a) => !a.startsWith("-") || a === "-n" || a === "--push" || a === "--all");
  }
  if (sub === "stash") return args[1] === "list" || args[1] === "show";
  // Only listing: `git tag`, `git tag -l|--list [pattern…]` (`git tag foo` creates).
  if (sub === "tag") {
    if (rest.length === 0) return true;
    return (rest[0] === "-l" || rest[0] === "--list") && rest.slice(1).every((a) => !a.startsWith("-"));
  }
  return false;
}

/** Whether one simple command only reads. `extraPrograms` lets a host
 * declare additional read-only binaries (its own tooling) without editing
 * the built-in tables — classification treats them exactly like the
 * built-in unconditional entries. */
export function isReadOnlySegment(segment: string, extraPrograms?: ReadonlySet<string>): boolean {
  const argv = segmentArgv(segment);
  const prog = argv[0];
  // `FOO=bar cmd` can change what `cmd` does (PATH, LD_PRELOAD, …).
  if (!prog || /^[A-Za-z_][A-Za-z0-9_]*=/.test(prog)) return false;
  const args = argv.slice(1);
  // Arithmetic operands are evaluated again, running substitutions that
  // quoting kept inert on the command line.
  if (/^(?:test|\[\[?|printf)$/.test(prog) && LITERAL_SUBSTITUTION.test(segment)) return false;
  // An argument supplied by a variable may turn out to be any option.
  if ((prog === "git" || ARG_CHECKED_PROGRAMS.has(prog)) && words(segment).some(isExpansionWord)) return false;
  if (prog === "git") return isReadOnlyGit(args);
  if (READ_ONLY_PROGRAMS.has(prog) || extraPrograms?.has(prog) === true) return true;
  if (ARG_CHECKED_PROGRAMS.has(prog)) return isArgCheckedReadOnly(prog, args);
  return false;
}

const LITERAL_SUBSTITUTION = /\$\(|`/;

function isExpansionWord(word: string): boolean {
  return /^"?\$/.test(word) && !/^"?\$(?:HOME\b|\{HOME\}|')/.test(word);
}

/** Variables zsh ties to a search path or evaluates as a hook. */
const ZSH_SPECIAL_VARS = new Set(["path", "fpath", "cdpath", "manpath", "module_path", "mailpath", "psvar", "watch", "fignore", "prompt"]);

/** Assignments that can change what later commands do. Lower-case names are
 * script locals by convention; anything else may be read by a program. */
export function assignsUnsafeVariable(parsed: ParsedCommand): boolean {
  return parsed.assigned.some((name) => !/^[a-z_][a-z0-9_]*$/.test(name) || ZSH_SPECIAL_VARS.has(name) || name.endsWith("_proxy"));
}

/** Every simple command in `command` only reads, and nothing is hidden in a
 * substitution or written through a redirection. */
export function isReadOnlyCommand(command: string, extraPrograms?: ReadonlySet<string>): boolean {
  const parsed = parseCommand(command);
  const { segments, opaque, assigned } = parsed;
  if (opaque || assignsUnsafeVariable(parsed)) return false;
  // Arithmetic, including an array subscript, runs substitution text it reads.
  if ((assigned.length > 0 || /\$\{\w+\[/.test(command)) && LITERAL_SUBSTITUTION.test(command)) return false;
  return segments.length > 0 && segments.every((seg) => isReadOnlySegment(seg, extraPrograms));
}

/** How a file-copying/-linking program names the files it writes. */
interface WriteTargetSpec {
  /** Short options that take a value (rest of the word, else the next word). */
  shortValue: string;
  /** Long options that take the next word as value when written without `=`. */
  longValue: string[];
  /** Options whose value is itself a write destination (e.g. `-t DIR`). */
  targetShort: string;
  targetLong: string[];
  /** Short/long flags that make every operand a destination (`install -d`). */
  allOperandsShort?: string | undefined;
  allOperandsLong?: string[] | undefined;
  /** Every operand is written (`tee`), rather than the last of two or more. */
  allOperands?: boolean | undefined;
  /** `host:path` / `rsync://` operands are remote, not local writes. */
  remoteOperands?: boolean | undefined;
}

const WRITE_TARGET_PROGRAMS: Record<string, WriteTargetSpec> = {
  touch: {
    shortValue: "dtr",
    longValue: ["--date", "--reference", "--time"],
    targetShort: "",
    targetLong: [],
    allOperands: true,
  },
  mkdir: {
    shortValue: "m",
    longValue: ["--mode", "--context"],
    targetShort: "",
    targetLong: [],
    allOperands: true,
  },
  rmdir: {
    shortValue: "",
    longValue: [],
    targetShort: "",
    targetLong: [],
    allOperands: true,
  },
  rm: {
    shortValue: "",
    longValue: [],
    targetShort: "",
    targetLong: [],
    allOperands: true,
  },
  unlink: {
    shortValue: "",
    longValue: [],
    targetShort: "",
    targetLong: [],
    allOperands: true,
  },
  truncate: {
    shortValue: "sr",
    longValue: ["--size", "--reference"],
    targetShort: "",
    targetLong: [],
    allOperands: true,
  },
  cp: {
    shortValue: "St",
    longValue: ["--suffix", "--target-directory"],
    targetShort: "t",
    targetLong: ["--target-directory"],
  },
  mv: {
    shortValue: "St",
    longValue: ["--suffix", "--target-directory"],
    targetShort: "t",
    targetLong: ["--target-directory"],
  },
  ln: {
    shortValue: "St",
    longValue: ["--suffix", "--target-directory"],
    targetShort: "t",
    targetLong: ["--target-directory"],
  },
  install: {
    shortValue: "gmoSt",
    longValue: ["--group", "--mode", "--owner", "--suffix", "--target-directory", "--strip-program"],
    targetShort: "t",
    targetLong: ["--target-directory"],
    allOperandsShort: "d",
    allOperandsLong: ["--directory"],
  },
  tee: {
    shortValue: "",
    longValue: [],
    targetShort: "",
    targetLong: [],
    allOperands: true,
  },
  rsync: {
    shortValue: "efBTM",
    longValue: [
      "--rsh",
      "--rsync-path",
      "--filter",
      "--exclude",
      "--include",
      "--exclude-from",
      "--include-from",
      "--files-from",
      "--temp-dir",
      "--backup-dir",
      "--partial-dir",
      "--log-file",
      "--write-batch",
      "--only-write-batch",
      "--read-batch",
      "--compare-dest",
      "--copy-dest",
      "--link-dest",
      "--suffix",
      "--chmod",
      "--chown",
      "--block-size",
      "--timeout",
      "--port",
      "--password-file",
      "--out-format",
    ],
    targetShort: "T",
    targetLong: ["--temp-dir", "--backup-dir", "--partial-dir", "--log-file", "--write-batch", "--only-write-batch"],
    remoteOperands: true,
  },
};

function outputInDir(outputDir: string | undefined, target: string): string {
  if (!outputDir || target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target)) return target;
  return `${outputDir.replace(/[\\/]+$/, "")}/${target}`;
}

function remoteBasename(url: string): string | null {
  const withoutQuery = url.split(/[?#]/, 1)[0] ?? "";
  const name = withoutQuery.slice(withoutQuery.lastIndexOf("/") + 1);
  return name.length > 0 && !/[:$`]/.test(name) ? name : null;
}

/** Explicit files written by curl, including remote-name output under --output-dir. */
function curlWriteTargets(argv: string[]): string[] {
  const explicit: string[] = [];
  let outputDir: string | undefined;
  let remoteName = false;
  const urls: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-o") {
      if (argv[i + 1]) explicit.push(argv[++i]!);
      continue;
    }
    if (a.startsWith("-o") && !a.startsWith("--") && a.length > 2) {
      explicit.push(a.slice(2));
      continue;
    }
    if (a === "--output") {
      if (argv[i + 1]) explicit.push(argv[++i]!);
      continue;
    }
    if (a.startsWith("--output=")) {
      explicit.push(a.slice("--output=".length));
      continue;
    }
    if (a === "--output-dir") {
      outputDir = argv[++i];
      continue;
    }
    if (a.startsWith("--output-dir=")) {
      outputDir = a.slice("--output-dir=".length);
      continue;
    }
    if (a === "-O" || a === "--remote-name" || a === "-J" || a === "--remote-header-name") {
      remoteName = true;
      continue;
    }
    if (/^-[A-Za-z]*[OJ][A-Za-z]*$/.test(a) && !a.startsWith("--")) {
      remoteName = true;
      continue;
    }
    if (!a.startsWith("-") && /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(a)) urls.push(a);
  }
  const out = explicit.map((target) => outputInDir(outputDir, target));
  if (remoteName) {
    for (const url of urls) {
      const name = remoteBasename(url);
      if (name) out.push(outputInDir(outputDir, name));
    }
  }
  return out;
}

/** Explicit files written by wget, including remote-name output under --directory-prefix. */
function wgetWriteTargets(argv: string[]): string[] {
  const out: string[] = [];
  let outputDir: string | undefined;
  const urls: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-O" || a === "--output-document") {
      if (argv[i + 1]) out.push(argv[++i]!);
      continue;
    }
    if (a.startsWith("-O") && !a.startsWith("--") && a.length > 2) {
      out.push(a.slice(2));
      continue;
    }
    if (a.startsWith("--output-document=")) {
      out.push(a.slice("--output-document=".length));
      continue;
    }
    if (a === "-P" || a === "--directory-prefix") {
      outputDir = argv[++i];
      continue;
    }
    if (a.startsWith("-P") && !a.startsWith("--") && a.length > 2) {
      outputDir = a.slice(2);
      continue;
    }
    if (a.startsWith("--directory-prefix=")) {
      outputDir = a.slice("--directory-prefix=".length);
      continue;
    }
    if (!a.startsWith("-") && /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(a)) urls.push(a);
  }
  for (const url of urls) {
    const name = remoteBasename(url);
    if (name) out.push(outputInDir(outputDir, name));
  }
  return out;
}

/** Files edited in place by `sed -i`. */
function sedWriteTargets(argv: string[]): string[] {
  let inPlace = false;
  let sawScript = false;
  let endOfOptions = false;
  const operands: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (endOfOptions) {
      operands.push(a);
      continue;
    }
    if (a === "--") {
      endOfOptions = true;
      continue;
    }
    if (a.startsWith("--")) {
      if (a === "--in-place" || a.startsWith("--in-place=")) inPlace = true;
      else if (a.startsWith("--expression=") || a.startsWith("--file=")) sawScript = true;
      else if ((a === "--expression" || a === "--file") && argv[i + 1] !== undefined) {
        i++;
        sawScript = true;
      }
      continue;
    }
    if (a.startsWith("-") && a !== "-") {
      for (let j = 1; j < a.length; j++) {
        const flag = a[j]!;
        if (flag === "i") {
          inPlace = true;
          break; // the rest of this word is the backup suffix
        }
        if (flag === "e" || flag === "f") {
          sawScript = true;
          if (j + 1 === a.length && argv[i + 1] !== undefined) i++;
          break;
        }
      }
      continue;
    }
    if (!sawScript) sawScript = true;
    else operands.push(a);
  }
  return inPlace ? operands : [];
}

/** Directories tar extracts into (`tar xf … -C DIR`). */
function tarWriteTargets(argv: string[]): string[] {
  let extracting = false;
  const out: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("-") && i === 1 && /^[A-Za-z]*x[A-Za-z]*$/.test(a)) extracting = true;
    if (a.startsWith("--extract") || a === "-x" || (/^-[A-Za-z]*x[A-Za-z]*$/.test(a) && !a.startsWith("--"))) extracting = true;
    if (a === "-C" || a === "--directory") {
      if (argv[i + 1]) out.push(argv[++i]!);
      continue;
    }
    if (a.startsWith("--directory=")) out.push(a.slice("--directory=".length));
  }
  return extracting ? out : [];
}

/** Inline interpreter scripts that name `.git` at all are treated as potential
 * metadata writes: the same string machinery can read or write and the shell
 * text cannot establish the access mode. */
function interpreterWriteTargets(argv: string[]): string[] {
  const prog = argv[0]!.slice(argv[0]!.lastIndexOf("/") + 1);
  const inline =
    prog === "python" || prog === "python3" || prog === "python2"
      ? argv.includes("-c")
      : prog === "node" || prog === "deno" || prog === "bun"
        ? argv.some((a) => a === "-e" || a === "--eval" || a.startsWith("--eval="))
        : false;
  if (!inline) return [];
  return argv.slice(1).some((a) => /\.git(?:[/"'`;)\s]|$)/.test(a)) ? [".git"] : [];
}

/** Destinations one argv (program first) writes, per {@link WRITE_TARGET_PROGRAMS}
 * (plus `dd of=`). Best-effort; unknown options are treated as flags. */
export function programWriteTargets(argv: string[]): string[] {
  const prog = argv[0]!.slice(argv[0]!.lastIndexOf("/") + 1);
  if (prog === "dd") {
    return argv
      .slice(1)
      .filter((a) => a.startsWith("of="))
      .map((a) => a.slice(3));
  }
  if (prog === "curl") return curlWriteTargets(argv);
  if (prog === "wget") return wgetWriteTargets(argv);
  if (prog === "sed") return sedWriteTargets(argv);
  if (prog === "tar") return tarWriteTargets(argv);
  const interpreted = interpreterWriteTargets(argv);
  if (interpreted.length > 0) return interpreted;
  const spec = WRITE_TARGET_PROGRAMS[prog];
  if (!spec) return [];
  const targets: string[] = [];
  const operands: string[] = [];
  let allOperands = spec.allOperands === true;
  let explicitTarget = false;
  let endOfOptions = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (endOfOptions || a === "-" || !a.startsWith("-")) {
      operands.push(a);
      continue;
    }
    if (a === "--") {
      endOfOptions = true;
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq >= 0 ? a.slice(0, eq) : a;
      let value = eq >= 0 ? a.slice(eq + 1) : undefined;
      if (value === undefined && spec.longValue.includes(name)) value = argv[++i];
      if (value !== undefined && spec.targetLong.includes(name)) {
        targets.push(value);
        explicitTarget = true;
      }
      if (spec.allOperandsLong?.includes(name)) allOperands = true;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const f = a[j]!;
      if (spec.allOperandsShort?.includes(f)) allOperands = true;
      if (spec.shortValue.includes(f)) {
        const value = j + 1 < a.length ? a.slice(j + 1) : argv[++i];
        if (value !== undefined && spec.targetShort.includes(f)) {
          targets.push(value);
          explicitTarget = true;
        }
        break;
      }
    }
  }
  if (allOperands) targets.push(...operands.filter((o) => o !== "-"));
  else if (!explicitTarget && operands.length >= 2) targets.push(operands[operands.length - 1]!);
  return spec.remoteOperands ? targets.filter((t) => !/^[^/]*:/.test(t)) : targets;
}

/** Shell home expansion of a literal write target (`~/x`, `$HOME/x`). */
export function expandHome(p: string): string {
  if (p === "~" || p.startsWith("~/")) return homedir() + p.slice(1);
  const m = /^(?:\$HOME|\$\{HOME\})(?=\/|$)/.exec(p);
  return m ? homedir() + p.slice(m[0].length) : p;
}

function commandArgvVariants(command: string): string[][] {
  const raw = words(command);
  let k = 0;
  while (k < raw.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw[k]!)) k++;
  if (k >= raw.length) return [];
  const plain = raw.slice(k).map(unquote);
  return [segmentArgv(raw.slice(k).join(" ")), plain].filter((argv) => argv.length > 0);
}

/** Arguments after a `git config` invocation, or null for another command. */
function gitConfigArgs(argv: string[]): string[] | null {
  const prog = argv[0]!.slice(argv[0]!.lastIndexOf("/") + 1);
  if (prog !== "git") return null;
  const valueOpts = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (valueOpts.has(a)) {
      i += 2;
      continue;
    }
    if (/^--(?:git-dir|work-tree|namespace|exec-path|config-env)=/.test(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  return argv[i] === "config" ? argv.slice(i + 1) : null;
}

/** Whether one git config invocation changes configuration rather than only
 * reading it. Single-key lookup forms stay outside the metadata floor. */
function mutatingGitConfigArgs(args: string[]): boolean {
  const readOnly = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l"]);
  const mutating = new Set(["--add", "--unset", "--unset-all", "--replace-all", "--remove-section", "--rename-section", "--edit", "-e"]);
  const valueOpts = new Set(["--type", "--default", "--file", "--blob"]);
  let read = false;
  const positional: string[] = [];
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!endOfOptions && a === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && mutating.has(a)) return true;
    if (!endOfOptions && readOnly.has(a)) {
      read = true;
      continue;
    }
    if (!endOfOptions && valueOpts.has(a)) {
      i++;
      continue;
    }
    if (!endOfOptions && a.startsWith("-")) continue;
    positional.push(a);
  }
  if (read) return false;
  return positional.length !== 1;
}

/** True when a command line includes a git invocation that writes repository
 * configuration. Git objects/index/refs are ordinary git state, but config can
 * redirect hooks and helper execution, so mutation stays behind confirmation
 * even when the OS metadata carve cannot see a repository created after the
 * session policy was first assembled. */
export function gitConfigMutationHit(parsed: ParsedCommand): boolean {
  for (const command of parsed.commands) {
    for (const argv of commandArgvVariants(command)) {
      const args = gitConfigArgs(argv);
      if (args && mutatingGitConfigArgs(args)) return true;
    }
  }
  return false;
}

/**
 * Every path a bash command may write as a file: output redirections plus the
 * destinations of cp / mv / tee / install / ln / rsync / dd / curl / wget /
 * sed -i / tar extraction, wherever they run
 * (chained, nested in substitutions, or behind `sudo` / `env` / `xargs` / `sh -c`).
 * Feeds the sensitive-path / `.git` floor and the workspace-boundary check.
 * `~` / `$HOME` are expanded; other variable or substitution paths are
 * skipped (best-effort — they cannot be resolved from the text).
 */
export function extractBashWriteTargets(command: string, parsed: ParsedCommand = parseCommand(command)): string[] {
  const out = new Set([...extractRedirectWriteTargets(command), ...parsed.writes.map((w) => w.target)].filter((t) => !/[$`]/.test(expandHome(t))));
  for (const cmd of parsed.commands) {
    // `commands` holds both raw text (redirections included, quotes kept) and
    // normalised argv (quotes removed, so a bare `<` may be a literal operand):
    // read each both ways and keep the union, erring towards more targets.
    for (const argv of commandArgvVariants(cmd)) {
      for (const target of programWriteTargets(argv)) {
        const t = expandHome(target);
        if (!t || /[$`]/.test(t) || /^\/dev\/(null|stdout|stderr|fd\/\d+)$/.test(t)) continue;
        out.add(t);
      }
    }
  }
  return [...out].map(expandHome);
}
