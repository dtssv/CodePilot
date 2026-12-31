// Widen a sandbox policy by one missing capability after a structured jail
// denial. The denial itself is attributed from the command and the policy.

import { dirname, resolve } from "node:path";
import type { ResolvedSandbox, SandboxDenialKind, SandboxNetworkWidening } from "@codepilot/contracts/sandbox.js";
import { winPathToWsl } from "./pathUtils.js";
import { isBroadWritableRoot } from "./policyGeometry.js";
import { sensitivePathHit } from "./sensitivePaths.js";

/** The policy a retry would run under once the fence `kind` names is lifted,
 * or undefined when that fence is not up: the jail did not cause the failure,
 * so a retry would only repeat it. For `network`, `host-network` lifts proxy
 * and network-namespace enforcement for the one retry so raw sockets / ICMP /
 * DNS can reach the host network while filesystem fences stay up; the default
 * `proxy-allowlist` only adds `target` to the loopback HTTP proxy allowlist. */
export function widenSandboxForDenial(
  policy: ResolvedSandbox,
  kind: SandboxDenialKind,
  target?: string,
  opts?: { networkWidening?: SandboxNetworkWidening | undefined },
): ResolvedSandbox | undefined {
  if (policy.mode === "off") return undefined;
  if (kind === "network") {
    if (policy.networkPolicy.mode === "full") return undefined;
    if (opts?.networkWidening === "host-network") {
      return {
        ...policy,
        network: true,
        networkPolicy: { ...policy.networkPolicy, mode: "full" },
      };
    }
    if (!target) return undefined;
    const allow = policy.networkPolicy.allow.includes(target) ? policy.networkPolicy.allow : [...policy.networkPolicy.allow, target];
    return {
      ...policy,
      network: true,
      networkPolicy: { ...policy.networkPolicy, mode: "proxy", allow },
    };
  }
  if (kind === "read") return policy.strictReadModel ? { ...policy, strictReadModel: false } : undefined;
  if (kind === "write" && target) {
    const cwd = policy.writableRoots[0] ?? process.cwd();
    const wide = (path: string): boolean => {
      const abs = resolve(path);
      return isBroadWritableRoot(abs, cwd) || sensitivePathHit(abs, "write", cwd) !== null;
    };
    const extra = [target, dirname(target)].filter((path) => !policy.writableRoots.includes(path) && !wide(path));
    if (extra.length === 0) return undefined;
    return { ...policy, writableRoots: [...policy.writableRoots, ...extra] };
  }
  return { ...policy, mode: "off" };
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
    const outputConfirms = (output.match(/\b[A-Za-z]:[^\s"'`|;&<>]*/g) ?? []).some((t) => commandLetters.has(t[0]!.toLowerCase()));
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
