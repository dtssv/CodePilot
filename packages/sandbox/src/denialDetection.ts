// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

import { existsSync, readFileSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import type { SandboxConfig } from "@codepilot/contracts/permissions.js";
import { filterSpuriousWritablePaths } from "@codepilot/paths/deliveryRoots.js";
import { projectStatePath } from "@codepilot/paths/projectState.js";
import { detectSandboxBackend, slirp4netnsPath } from "./backend.js";
import { winPathToWsl } from "./pathUtils.js";
import { parseShell } from "./shellParse.js";
import {
  type DangerCheck,
  type PathCheckResult,
  type ResolvedSandbox,
  SANDBOX_PROMPT_EXTRA_ROOTS_CAP,
  type SandboxBackend,
  type SandboxMode,
} from "@codepilot/contracts/sandbox.js";


/** True when command output looks like an OS-sandbox write denial (not a
 * parsed path heuristic — just errno-style messages from seatbelt/bwrap). */
export function looksLikeSandboxWriteDenial(text: string): boolean {
  return (
    /Operation not permitted/i.test(text) ||
    /Read-only file system/i.test(text) ||
    /Permission denied/i.test(text) ||
    /\bEPERM\b|\bEROFS\b|\bEACCES\b/.test(text)
  );
}

/** True when command output looks like a network failure the sandbox likely
 * caused (disabled network / bwrap --unshare-net / proxy allowlist). Used to
 * nudge toward a one-command escalation. Deliberately broad. */
export function looksLikeSandboxNetworkDenial(text: string): boolean {
  return (
    /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT)\b/.test(text) ||
    /Could not resolve host/i.test(text) ||
    /Temporary failure in name resolution/i.test(text) ||
    /Network is unreachable/i.test(text) ||
    /Connection refused/i.test(text) ||
    /(getaddrinfo|dns).{0,40}(failed|ENOTFOUND|EAI_AGAIN)/i.test(text) ||
    /proxy.{0,30}(refused|denied|blocked)/i.test(text)
  );
}

// ---------------------------------------------------------------------------
// Windows-ism repair hints for the WSL execution environment
// ---------------------------------------------------------------------------

/** cmd.exe builtins and commands with no presence in a Linux distro, mapped
 * to their POSIX equivalents. `type` is deliberately absent: it is a POSIX
 * shell builtin too, so its failure mode never produces the signatures below. */
const CMD_ONLY_WORDS: Readonly<Record<string, string>> = {
  dir: "ls",
  copy: "cp",
  move: "mv",
  del: "rm",
  erase: "rm",
  ren: "mv",
  rename: "mv",
  cls: "clear",
  xcopy: "cp -r",
  robocopy: "cp -r",
  tasklist: "ps aux",
  taskkill: "kill",
  ipconfig: "ip addr",
  tree: "ls -R",
  ver: "uname -a",
};

/** Words a shell reported as not found. bash prints
 * `bash: line 1: dir: command not found` (or `<word>: command not found`),
 * dash prints `sh: 1: dir: not found` — in every form the word sits
 * immediately before the colon that introduces the message, so the extraction
 * keys on the message rather than the shell-specific prefix. */
function notFoundWords(output: string): string[] {
  const words: string[] = [];
  for (const m of output.matchAll(/([\w.+-]+): (?:command not found|not found)/g)) {
    words.push(m[1]!);
  }
  return words;
}

function driveTokensOf(text: string): string[] {
  return text.match(/\b[A-Za-z]:[\\/][^\s"'`|;&<>]*/g) ?? [];
}

/** When a command failed inside the WSL Linux shell because it was written
 * in Windows idioms, return one actionable repair hint; null when nothing
 * recognizable matches. Output evidence is required for every signature so
 * legitimate uses (a drive path passed to a Windows exe through interop, a
 * bare `dir` argument to a Linux tool) never produce a hint. */
export function windowsIsmInWslHint(command: string, output: string): string | null {
  for (const word of notFoundWords(output)) {
    const posix = CMD_ONLY_WORDS[word.toLowerCase()];
    if (posix) {
      return (
        `[wsl hint] \`${word}\` is a cmd.exe builtin — sandboxed bash runs in Linux /bin/sh inside WSL. ` +
        `POSIX equivalent: \`${posix}\` (cheat sheet: ls/cp/mv/rm/cat/ps; absolute Windows paths use the /mnt/<drive>/ form inside bash).`
      );
    }
  }
  const drivesInCommand = driveTokensOf(command);
  if (drivesInCommand.length > 0 && /No such file or directory/.test(output)) {
    const commandLetters = new Set(drivesInCommand.map((t) => t[0]!.toLowerCase()));
    const outputConfirms = (output.match(/\b[A-Za-z]:[^\s"'`|;&<>]*/g) ?? []).some((t) =>
      commandLetters.has(t[0]!.toLowerCase()),
    );
    if (outputConfirms) {
      const token = drivesInCommand[0]!;
      return (
        `[wsl hint] Windows paths do not exist inside Linux bash — write \`${token}\` as \`${winPathToWsl(token)}\`. ` +
        "cwd is already translated so relative paths just work; file tools (read_file/write_file/edit_file) keep the Windows form — only bash needs /mnt/<drive>/."
      );
    }
  }
  if (/exec format error|cannot execute binary file/i.test(output) && /\.exe\b/i.test(command)) {
    return (
      "[wsl hint] the Windows executable cannot run inside the distro — WSL interop is disabled or the binary is not Linux-native. " +
      "Install the Linux build inside the distro, or use `escalate_sandbox` so the command runs in native Windows cmd.exe."
    );
  }
  return null;
}
