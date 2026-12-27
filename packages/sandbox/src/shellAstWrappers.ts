// Shell wrapper peeling and word unquoting for shellAst.ts: command
// wrappers (env/sudo/xargs/…) reduced to the argv or script they exec, plus
// shell quote removal applied to command words.

/** Options taking a separate value, per wrapper. */
const WRAPPER_VALUE_OPTS: Record<string, Set<string>> = {
  sudo: new Set([
    "-u",
    "-g",
    "-h",
    "-p",
    "-C",
    "-r",
    "-t",
    "-U",
    "-D",
    "-R",
    "-T",
    "--user",
    "--group",
    "--host",
    "--prompt",
    "--close-from",
    "--role",
    "--type",
    "--other-user",
    "--chdir",
    "--chroot",
    "--command-timeout",
  ]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "-C", "-P", "--unset", "--chdir"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
  xargs: new Set(["-I", "-J", "-L", "-n", "-P", "-R", "-S", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--max-chars", "--delimiter", "--arg-file"]),
  exec: new Set(["-a"]),
  watch: new Set(["-n", "--interval"]),
  chrt: new Set(["-T", "-P", "-D"]),
  repeat: new Set(),
  taskset: new Set(),
  chroot: new Set(["-u", "-g", "-G", "--userspec", "--groups"]),
  flock: new Set(["-w", "-E", "--timeout", "--wait", "--conflict-exit-code"]),
  parallel: new Set(["-j", "-I", "-a", "-S", "--jobs", "--arg-file", "--colsep", "--sshlogin"]),
  runuser: new Set(["-u", "-g", "-G", "--user", "--group", "--supp-group"]),
  pkexec: new Set(["--user"]),
  strace: new Set(["-e", "-o", "-p", "-s", "-u", "-a", "-E", "-I", "-O", "-S", "-P", "-X"]),
  ltrace: new Set(["-e", "-o", "-p", "-s", "-u", "-a", "-l", "-n", "-x", "-D", "-F"]),
  nsenter: new Set(["-t", "-S", "-G", "--target", "--setuid", "--setgid"]),
  unshare: new Set(["-S", "-G", "-R", "-w", "--setuid", "--setgid", "--root", "--wd"]),
  "sandbox-exec": new Set(["-f", "-n", "-p", "-D"]),
  arch: new Set(["-d", "-e"]),
  "systemd-run": new Set(["-p", "-u", "-M", "-H", "-E", "--unit", "--property", "--slice", "--setenv", "--uid", "--gid"]),
  caffeinate: new Set(["-t", "-w"]),
};

const PLAIN_WRAPPERS = new Set([
  "command",
  "builtin",
  "nohup",
  "time",
  "unbuffer",
  "noglob",
  "nocorrect",
  "-",
  "setsid",
  "busybox",
  "toybox",
  "dbus-run-session",
]);

/** Wrappers whose first operand is their own, not the program's. */
const OPERAND_WRAPPERS = new Set(["timeout", "repeat", "taskset", "chroot", "flock", "chrt"]);

export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);

/** Shell flags that consume the next argv as their value. */
const SHELL_VALUE_FLAGS = new Set(["-o", "+o", "--rcfile", "--init-file", "--inputrc"]);

/**
 * Whether a shell invocation reads its commands from stdin: no `-c` payload,
 * no script-file operand, or an explicit `-s`. Approximate by design — a
 * misread operand means more opacity, never less.
 */
export function shellReadsStdin(args: string[]): boolean {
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

export interface Unwrapped {
  /** The argv the wrapper execs, or a script it hands to a shell. */
  run: string[] | string;
  /** Directory the wrapper switches to first. */
  chdir?: string | undefined;
  /** Text the wrapper replaces inside `run` before executing it. */
  placeholder?: string | undefined;
  /** The argv if an unrecognised long option consumed the word after it. */
  alternate?: string[] | undefined;
}

const CHDIR_OPTS: Record<string, RegExp> = {
  env: /^(?:-C|--chdir)(?:=|$)/,
  sudo: /^(?:-D|--chdir)(?:=|$)/,
};

/** What a wrapper runs, or null when `prog` is not a wrapper. */
export function unwrap(prog: string, args: string[]): Unwrapped | null {
  if (prog === "eval") return { run: args.join(" ") };
  if (prog === "alias") {
    return {
      run: args
        .filter((a) => a.includes("="))
        .map((a) => a.slice(a.indexOf("=") + 1))
        .join("\n"),
    };
  }
  if (prog === "command" && /^-[pvV]*[vV]/.test(args[0] ?? "")) return null;
  if (prog === "trap") {
    const action = args.find((a) => a !== "--");
    return action && !action.startsWith("-") ? { run: action } : null;
  }
  if (prog === "su" || prog === "script" || (prog === "runuser" && args.some((a) => /^(?:-c|--command)/.test(a)))) {
    const at = args.findIndex((a) => /^(?:-[A-Za-z]*c|--command)$/.test(a));
    if (at >= 0) return { run: args[at + 1] ?? "" };
    const inline = args.find((a) => a.startsWith("--command="));
    if (inline) return { run: inline.slice("--command=".length) };
    // BSD `script [-opts] file command …`
    const operands = prog === "script" ? args.slice(args.findIndex((a) => !a.startsWith("-")) + 1) : [];
    return { run: operands };
  }
  if (SHELLS.has(prog)) {
    for (let k = 0; k < args.length; k++) {
      const a = args[k]!;
      if (a === "--") break;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) return { run: args[k + 1] ?? "" };
      if (!a.startsWith("-") && !a.startsWith("+")) break;
    }
    return null;
  }
  if (PLAIN_WRAPPERS.has(prog)) {
    let k = 0;
    while (k < args.length && args[k]!.startsWith("-") && args[k] !== "-") k++;
    return { run: args.slice(k) };
  }
  const valueOpts = WRAPPER_VALUE_OPTS[prog];
  if (!valueOpts) return null;
  let chdir: string | undefined;
  let placeholder: string | undefined;
  let ambiguous = false;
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
    if (prog === "env" && /^(?:-[iv0]*S|--split-string)/.test(a)) {
      const first = a.replace(/^(?:-[iv0]*S|--split-string=?)/, "");
      return {
        run: [first, ...args.slice(k + 1)].join(" "),
        ...(chdir !== undefined ? { chdir } : {}),
      };
    }
    if (prog === "flock" && (a === "-c" || a === "--command")) return { run: args[k + 1] ?? "" };
    if (!a.startsWith("-") || a === "-") break;
    if (CHDIR_OPTS[prog]?.test(a)) chdir = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[k + 1];
    if (prog === "xargs" && /^(?:-I|-J|--replace|-i)/.test(a)) {
      const joined = a.replace(/^(?:-I|-J|-i|--replace=?)/, "");
      placeholder = joined || (/^-[IJ]$/.test(a) ? args[k + 1] : "{}");
    }
    if (prog === "nice" && /^-\d+$/.test(a)) {
      k++;
      continue;
    }
    if (a.startsWith("--") && !a.includes("=") && !valueOpts.has(a)) ambiguous = true;
    k += takesNextWord(a, valueOpts) ? 2 : 1;
  }
  if (OPERAND_WRAPPERS.has(prog) && k < args.length) k++;
  if (prog === "flock" && (args[k] === "-c" || args[k] === "--command")) return { run: args[k + 1] ?? "" };
  const run = args.slice(k);
  return {
    // watch and parallel hand their operands to a shell as one script; with
    // no program word, parallel runs its inputs themselves.
    run: prog === "watch" ? run.join(" ") : prog === "parallel" ? (/^(?:\{|:::)/.test(run[0] ?? "") ? "" : run.join(" ")) : run,
    ...(chdir !== undefined ? { chdir } : {}),
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...(ambiguous && run.length > 1 ? { alternate: run.slice(1) } : {}),
  };
}

/** `-u root`, `--user root`, and clusters ending in a value option (`-nu root`). */
function takesNextWord(option: string, valueOpts: Set<string>): boolean {
  if (valueOpts.has(option)) return true;
  if (!/^-[A-Za-z]{2,}$/.test(option)) return false;
  const letters = [...option.slice(1)];
  return letters.findIndex((c) => valueOpts.has(`-${c}`)) === letters.length - 1;
}

const ANSI_C_ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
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
