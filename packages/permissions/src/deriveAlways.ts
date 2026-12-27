// Derivation of the rules an "always allow" grant records for a bash command:
//  - the command is parsed into segments and each non-read-only, not-already-
//    covered segment gets its own rule — never one opaque whole-command blob;
//  - the rule for a normal program is a prefix over its semantic head
//    (`npm test *`, `git status *`), so parameter variation stays covered;
//  - interpreter envelopes (`node -e`, `sh -c`, `npm run`, …) never generalize:
//    their payload IS the argument vector, so they fall back to exact-match;
//  - indirect execution whose payload is invisible to static analysis (a bare
//    stdin shell) cannot be approved-later at all — "always" is not offered;
//  - dangerous commands only ever narrow to the exact line (single segment).

import { parseCommand, isReadOnlySegment } from "./commandSafety.js";
import { firstMatch, literalRule, stripSimpleWrappers, tokenizeShellArgv } from "./bashRules.js";
import { checkDangerousCommand } from "@codepilot/sandbox/sandbox.js";

export interface BashAlwaysDerivation {
  /** The session rules an "always" grant records. Empty when kind is "none". */
  rules: string[];
  /** "prefix": semantic-head prefixes. "exact": at least one exact-line rule
   * (interpreter payload, exec-altering flags, opaque text). "none": always
   * cannot cover this command — the UI must not offer it. */
  kind: "prefix" | "exact" | "none";
  /** Segment texts that forced the prompt (not read-only, not rule-covered) —
   * the "which command triggered this" display. */
  triggers: string[];
  /** Why the derivation narrowed to exact/none, for the approval hint. */
  reason?: string | undefined;
}

/** Programs whose argv is itself the program to run: generalizing their head
 * would approve arbitrary payloads, so they narrow to exact-match only. */
const ENVELOPE_PROGRAMS = new Set([
  "sh",
  "bash",
  "dash",
  "zsh",
  "ksh",
  "ash",
  "fish",
  "node",
  "nodejs",
  "deno",
  "bun",
  "python",
  "python2",
  "python3",
  "pythonw",
  "py",
  "pyw",
  "pypy",
  "pypy3",
  "perl",
  "ruby",
  "php",
  "lua",
  "julia",
  "rscript",
  "osascript",
  "pwsh",
  "powershell",
  "cmd",
  "eval",
]);

/** Programs that exec their operand vector through a privilege/exec wrapper:
 * the wrapped command varies independently, exact-match only. */
const EXEC_WRAPPER_PROGRAMS = new Set(["sudo", "doas", "env", "xargs", "watch", "setsid", "flock", "ionice", "chrt", "npx", "bunx"]);

/** `<prog> <sub>` pairs that run user-authored script bodies — generalizing
 * the pair (`npm run *`) would approve every script in the project. */
const RUN_SUBCOMMANDS = new Set(["npm run", "npm exec", "pnpm run", "pnpm exec", "yarn run", "bun run", "bun x", "deno task"]);

/** Programs whose wildcard prefix could cover a catastrophic variant the
 * dangerous-command table (commandChecks.ts) flags — and user-authored
 * precise rules are trusted as-is even over dangerous commands, so a derived
 * `bash(rm *)` would silently pre-answer `rm -rf ~`. The system must never
 * derive such coverage: destruction/media/privilege operands ARE the payload,
 * exact-match only. Keep in sync with checkDangerousArgv. */
const EXACT_ONLY_PROGRAMS = new Set([
  "rm",
  "rmdir",
  "shred",
  "unlink",
  "truncate",
  "dd",
  "wipefs",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "chmod",
  "chown",
  "chgrp",
  // Query envelopes: the statement is the payload (`psql -c 'DROP TABLE …'`
  // is a dangerous-table pattern), same shape as interpreters.
  "psql",
  "mysql",
  "mongosh",
  "mongo",
  "redis-cli",
  "sqlite3",
  // Network-egress tools: a wildcard would pre-answer every future upload
  // (the network-upload ask exists precisely because destination and body
  // vary per call) — exact repetition is coverable, families are not.
  "curl",
  "wget",
  "scp",
  "sftp",
  "rsync",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "ssh",
]);

/** git subcommands with catastrophic variants in the dangerous table
 * (force push, reset --hard, clean -fx): a `git push *` prefix would be
 * trusted as precise coverage for `git push --force`, so these narrow to
 * exact-match only. Other subcommands (add/commit/checkout/…) generalize
 * normally — the table flags no variant of them. */
const GIT_EXACT_SUBCOMMANDS = new Set(["push", "reset", "clean"]);

// Program-aware prefix depth: the prefix
// names what the command DOES, so `docker ps -a` approves `docker ps *`,
// never all of `docker`.
const TWO_WORD = new Set([
  "bazel",
  "brew",
  "bun",
  "cargo",
  "cdk",
  "cf",
  "cmake",
  "composer",
  "consul",
  "crictl",
  "deno",
  "docker",
  "eksctl",
  "firebase",
  "flyctl",
  "git",
  "go",
  "gradle",
  "helm",
  "heroku",
  "hugo",
  "ip",
  "kind",
  "kubectl",
  "kustomize",
  "make",
  "mc",
  "minikube",
  "mongosh",
  "mysql",
  "mvn",
  "ng",
  "npm",
  "npx",
  "nvm",
  "nx",
  "openssl",
  "pip",
  "pipenv",
  "pnpm",
  "poetry",
  "podman",
  "psql",
  "pulumi",
  "python",
  "pyenv",
  "rake",
  "rbenv",
  "terraform",
  "tmux",
  "vault",
  "yarn",
  "corepack",
  "systemctl",
  "apt",
  "apt-get",
  "dnf",
  "yum",
  "pacman",
]);
const THREE_WORD = new Set(["aws", "az", "doctl", "gcloud", "gh", "sfdx"]);
const THREE_PAIR = new Set([
  "bun run",
  "bun x",
  "cargo add",
  "cargo run",
  "consul kv",
  "deno task",
  "docker builder",
  "docker compose",
  "docker container",
  "docker image",
  "docker network",
  "docker volume",
  "eksctl create",
  "git config",
  "git remote",
  "git stash",
  "ip addr",
  "ip link",
  "ip netns",
  "ip route",
  "kind create",
  "kubectl kustomize",
  "kubectl rollout",
  "npm run",
  "pnpm run",
  "yarn run",
]);

/** Shells that execute stdin when given neither `-c` nor a script operand:
 * the payload is data, invisible to the text — no rule can vouch. */
const STDIN_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash"]);

function basename(token: string): string {
  const i = token.replace(/\\/g, "/").lastIndexOf("/");
  return i >= 0 ? token.slice(i + 1) : token;
}

/** A token is safe to embed in a `bash(… *)` prefix rule text when it carries
 * no whitespace, glob or shell metacharacters. */
function cleanRuleToken(token: string): boolean {
  return token.length > 0 && !/[\s*?[\]{}()$`"';\\|&<>]/.test(token);
}

function isStdinShell(argv: string[]): boolean {
  const prog = basename(argv[0] ?? "");
  if (!STDIN_SHELLS.has(prog)) return false;
  const args = argv.slice(1).filter((a) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(a));
  if (args.includes("-c")) return false;
  if (args.includes("-s")) return true; // `-s` reads the script from stdin even with operands
  // A positional operand names a script file — statically visible. `-o`/`-O`
  // swallow their value, so it is not positional.
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") return args[i + 1] === undefined;
    if (a === "-o" || a === "-O") {
      i++;
      continue;
    }
    if (!a.startsWith("-") && !/^(?:\d*[<>])/.test(a)) return false;
  }
  return true;
}

/** True when a `find`/`git` invocation carries execution-altering flags that
 * must pin the rule to the exact line. */
function hasExecAlteringArgs(prog: string, argv: string[]): boolean {
  const args = argv.slice(1);
  if (prog === "find") {
    return args.some((a) => /^-(exec|execdir|ok|okdir|delete|rm|fprint|fprint0|fprintf|fls)$/.test(a) || a === "-files0-from");
  }
  if (prog === "fd") {
    return args.some((a) => a === "-x" || a === "-X" || a.startsWith("--exec"));
  }
  if (prog === "git") {
    // `git -c x=y …` / `git -C dir` / `--exec-path` change what runs before the
    // subcommand even starts — the subcommand prefix no longer describes it.
    for (const a of args) {
      if (!a.startsWith("-")) return false; // reached the subcommand
      if (a === "-c" || a === "-C" || a.startsWith("--exec-path") || a === "--git-dir" || a === "--work-tree") return true;
    }
  }
  if (prog === "xargs") return args.length > 0;
  return false;
}

interface SegmentDerivation {
  rule: string | null; // null → stdin-shell, nothing can vouch
  exact: boolean;
  why?: string | undefined;
}

function deriveSegmentRule(segment: string): SegmentDerivation {
  const rawArgv = tokenizeShellArgv(segment);
  if (rawArgv.length === 0) return { rule: null, exact: true, why: "unparseable segment" };
  // Redirection words are part of the segment text; they never enter argv here
  // because tokenizeArgv keeps them — drop simple redirect tokens best-effort.
  const argvNoRedir = rawArgv.filter((w) => !/^(?:\d*|&)?[<>]/.test(w));
  const argv = stripSimpleWrappers(argvNoRedir);
  if (argv.length === 0) return { rule: literalRule("bash", segment), exact: true };
  const head = argv[0]!;
  // Leading VAR=value assignments can change what the command does.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
    return {
      rule: literalRule("bash", segment),
      exact: true,
      why: "leading environment assignment",
    };
  }
  const prog = basename(head).toLowerCase();
  if (isStdinShell(argv)) {
    return {
      rule: null,
      exact: true,
      why: "indirect execution (script arrives via stdin)",
    };
  }
  if (prog === "eval") {
    return {
      rule: literalRule("bash", segment),
      exact: true,
      why: "eval re-parses its payload at runtime",
    };
  }
  if (ENVELOPE_PROGRAMS.has(prog)) {
    return {
      rule: literalRule("bash", segment),
      exact: true,
      why: `\`${prog}\` executes its arguments — only this exact line can be pre-approved`,
    };
  }
  if (EXEC_WRAPPER_PROGRAMS.has(prog)) {
    return {
      rule: literalRule("bash", segment),
      exact: true,
      why: `\`${prog}\` executes a wrapped command`,
    };
  }
  const sub = argv[1]?.toLowerCase();
  if (sub && RUN_SUBCOMMANDS.has(`${prog} ${sub}`)) {
    return {
      rule: literalRule("bash", segment),
      exact: true,
      why: `\`${prog} ${sub}\` runs a project script — only this exact line can be pre-approved`,
    };
  }
  if (EXACT_ONLY_PROGRAMS.has(prog) || prog.startsWith("mkfs")) {
    return {
      rule: literalRule("bash", segment),
      exact: true,
      why: `\`${prog}\` is destructive in ways a prefix cannot exclude — only this exact line can be pre-approved`,
    };
  }
  if (prog === "git" && sub && GIT_EXACT_SUBCOMMANDS.has(sub)) {
    return {
      rule: literalRule("bash", segment),
      exact: true,
      why: `\`git ${sub}\` has catastrophic variants (force/hard/-fx) a prefix cannot exclude — only this exact line can be pre-approved`,
    };
  }
  if (hasExecAlteringArgs(prog, argv)) {
    return {
      rule: literalRule("bash", segment),
      exact: true,
      why: "execution-altering flags",
    };
  }
  // Depth-table prefix: program (+ subcommand chain). Args beyond the head
  // drop out — parameter variation must not invalidate the grant.
  // Depth is a property of the PROGRAM, not of this invocation's arity: a
  // bare `git` must still satisfy the git depth rule (→ exact fallback)
  // rather than degenerate to a blanket `git *` that would cover push/reset.
  let depth = 1;
  if (sub && THREE_PAIR.has(`${prog} ${sub}`)) depth = 3;
  else if (THREE_WORD.has(prog)) depth = 3;
  else if (TWO_WORD.has(prog)) depth = 2;
  // `corepack` is a transparent shim: `corepack pnpm test` is a pnpm command.
  // At depth 2 the rule would be `corepack pnpm *` — covering `corepack pnpm
  // run <any script>` — so pass the manager's semantics through one level:
  // run/exec stays exact, everything else needs the three-word head.
  if (prog === "corepack" && sub && ["npm", "pnpm", "yarn", "bun", "npx"].includes(sub)) {
    const third = argv[2]?.toLowerCase();
    if (third === "run" || third === "exec" || (sub === "bun" && third === "x") || (sub === "deno" && third === "task")) {
      return {
        rule: literalRule("bash", segment),
        exact: true,
        why: `\`${sub} ${third}\` runs a project script — only this exact line can be pre-approved`,
      };
    }
    depth = 3;
  }
  // `npx`/`bunx` were caught above; a depth-3 prefix needs the tokens present.
  // For subcommand-semantics programs (depth > 1) the full head must be there
  // and contiguous: `git` alone must never generalize to `git *` (it would be
  // trusted as precise coverage for `git push --force`), and flags before the
  // subcommand (`npm --prefix x test`) mean the head is not what it seems.
  if (depth > 1) {
    if (argv.length < depth || argv.slice(1, depth).some((t) => t.startsWith("-"))) {
      return { rule: literalRule("bash", segment), exact: true };
    }
  }
  const headTokens = argv.slice(0, depth).filter((t) => !t.startsWith("-"));
  if (headTokens.length > 0) headTokens[0] = basename(headTokens[0]!);
  if (headTokens.length === 0 || !headTokens.every(cleanRuleToken)) {
    return { rule: literalRule("bash", segment), exact: true };
  }
  return { rule: `bash(${headTokens.join(" ")} *)`, exact: false };
}

/** Derive the "always allow" rules for one bash command line (already the
 * normalized primary). `existingRules` lets covered segments be skipped so
 * the grant names only what actually forced the prompt. */
export function deriveBashAlwaysRules(command: string, existingRules: string[] = []): BashAlwaysDerivation {
  const parsed = parseCommand(command);
  const exactWhole = (): BashAlwaysDerivation => ({
    rules: [literalRule("bash", command)],
    kind: "exact",
    triggers: parsed.segments.length > 0 ? parsed.segments : [command],
    reason: parsed.opaque ? "command has constructs static analysis cannot see through" : undefined,
  });
  if (parsed.segments.length === 0) {
    return {
      rules: [],
      kind: "none",
      triggers: [],
      reason: "unparseable command",
    };
  }
  if (parsed.opaque) {
    // A substitution makes the argv itself runtime-data-dependent: the exact
    // text `rm -rf $(cat target)` runs a DIFFERENT command once target
    // changes, so no text-shaped rule can vouch for it. Redirection/heredoc
    // opacity without substitution is fully text-determined — exact is sound
    // there.
    if (/\$\(|`|<\(|>\(/.test(command)) {
      return {
        rules: [],
        kind: "none",
        triggers: parsed.segments.length > 0 ? [...parsed.segments] : [command],
        reason: "command substitution makes the payload runtime-dependent — re-approval is required each time",
      };
    }
    // Stdin-shell opacity must not fall through to exact: `sh < script` keeps
    // one invariant text while the payload behind it mutates, so no
    // text-shaped rule can vouch — same verdict the per-segment path reaches.
    for (const seg of parsed.segments) {
      const argv = stripSimpleWrappers(tokenizeShellArgv(seg));
      if (argv.length > 0 && isStdinShell(argv)) {
        return {
          rules: [],
          kind: "none",
          triggers: [...parsed.segments],
          reason: "a shell executes stdin input no text-shaped rule can vouch for",
        };
      }
    }
    return exactWhole();
  }

  const danger = checkDangerousCommand(command);
  if (danger.dangerous) {
    if (parsed.segments.length === 1) {
      return {
        rules: [literalRule("bash", command)],
        kind: "exact",
        triggers: [...parsed.segments],
        reason: `dangerous command — only this exact line can be pre-approved`,
      };
    }
    return {
      rules: [],
      kind: "none",
      triggers: [...parsed.segments],
      reason: "dangerous compound command",
    };
  }

  const rules: string[] = [];
  const triggers: string[] = [];
  let sawExact = false;
  let firstWhy: string | undefined;
  for (const seg of parsed.segments) {
    if (isReadOnlySegment(seg)) continue;
    if (firstMatch(existingRules, "bash", seg, { command: seg })) continue;
    triggers.push(seg);
    const d = deriveSegmentRule(seg);
    if (d.rule === null) {
      return {
        rules: [],
        kind: "none",
        triggers,
        reason: d.why ?? "a segment executes invisible input",
      };
    }
    if (!rules.includes(d.rule)) rules.push(d.rule);
    if (d.exact) {
      sawExact = true;
      firstWhy ??= d.why;
    }
  }
  if (rules.length === 0) {
    // Everything is read-only or already covered — the prompt came from the
    // whole-command shape; an exact line grant is the only meaningful scope.
    return exactWhole();
  }
  // Cap the fan-out: beyond five rules one exact whole-line grant is more
  // honest than a rule flood.
  if (rules.length > 5) return exactWhole();
  return {
    rules,
    kind: sawExact ? "exact" : "prefix",
    triggers,
    ...(firstWhy ? { reason: firstWhy } : {}),
  };
}
