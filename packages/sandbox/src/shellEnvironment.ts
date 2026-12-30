// What the model needs to know about the shell behind `bash`: dialect, path
// form, and how to reach native executables. These facts are fixed for a host,
// so they belong in the cached prompt tier; posture that can change mid-session
// (mode, network, writable roots) stays in the volatile sandbox note.

import { detectSandboxEnforcement, wslEnvironmentProbe } from "./backend.js";

/** Shell facts that hold while the sandbox is on. Empty when the shell is an
 * ordinary POSIX shell, which needs no explanation. */
export function formatShellEnvironment(opts: {
  backend: string;
  platform: NodeJS.Platform;
  /** User-configured shell binary; replaces the platform default when no
   * backend supplies its own launcher. */
  configuredShell?: string | undefined;
  /** Probed facts about the WSL distro. Absent or null → the conditional lines
   * stay out rather than claiming unprobed capabilities. */
  wsl?: { interop: boolean; missingTools: readonly string[] } | null | undefined;
}): string {
  if (opts.backend === "wsl-bwrap") {
    const lines = [
      "bash runs in Linux /bin/sh inside WSL2: POSIX syntax only. cwd is already translated; " +
        "absolute paths inside bash use /mnt/<drive>/... (D:\\x\\y → /mnt/d/x/y). File tools keep Windows paths.",
    ];
    if (opts.wsl && opts.wsl.missingTools.length > 0) {
      lines.push(`Missing in WSL: ${opts.wsl.missingTools.join(", ")} — Windows toolchains require host access.`);
    }
    lines.push(
      "Windows .exe interop runs outside the jail, so it is not usable inside sandboxed bash. Run host-only " +
        "commands normally (no preemptive flag): the sandbox failure path adjudicates a one-command host retry " +
        "in WSL bash with the jail removed (keep POSIX syntax and `/mnt/<drive>/...` paths). " +
        "`escalate_sandbox` is only for an explicit one-command request after a denial.",
    );
    return lines.join("\n");
  }
  if (opts.platform !== "win32") return "";
  // The win32-* launchers always go through cmd.exe; without a launcher the
  // configured shell decides, and its dialect is the user's to know.
  if (!opts.backend.startsWith("win32-") && opts.configuredShell?.trim()) return "";
  return "bash runs in native Windows cmd.exe: use cmd syntax and Windows paths, not POSIX.";
}

/** Resolve {@link formatShellEnvironment} for this host. */
export async function shellEnvironmentNote(configuredShell?: string): Promise<string> {
  const { backend } = detectSandboxEnforcement();
  return formatShellEnvironment({
    backend,
    platform: process.platform,
    configuredShell,
    wsl: backend === "wsl-bwrap" ? await wslEnvironmentProbe() : null,
  });
}

/** Volatile note for mode=off. On Windows, turning the sandbox off also swaps
 * the shell, so the note has to override the cached shell facts. */
export function formatSandboxOffNote(opts: { backend: string; configuredShell?: string | undefined }): string {
  const base = "Sandbox: mode=off (no OS confinement).";
  if (opts.backend !== "wsl-bwrap") return base;
  const shell = opts.configuredShell?.trim();
  return (
    `${base} bash now runs ` +
    (shell ? `in ${shell} on Windows` : "in native Windows cmd.exe (cmd syntax, Windows paths)") +
    "; the WSL rules in <shell_environment> do not apply."
  );
}
