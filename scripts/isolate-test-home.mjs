// Redirect the process home used by tests onto a throwaway directory.
// Call this before any module reads ~/.codepilot. CODEPILOT_REAL_HOME keeps
// the developer home so later checks can refuse to touch it.

import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

/**
 * POSIX shell fixtures assume `sh` and coreutils are on PATH. Git for Windows
 * installs them under usr/bin but puts only cmd/ on PATH, so discover the
 * sibling directory from git.exe without spawning a process. Leave an existing
 * working sh alone.
 */
function exposeGitShellOnWindowsPath() {
  if (process.platform !== "win32") return;
  const pathValue = process.env.PATH ?? process.env.Path ?? "";
  const dirs = pathValue.split(delimiter).filter(Boolean);
  if (dirs.some((dir) => existsSync(join(dir, "sh.exe")))) return;
  const candidates = [];
  for (const dir of dirs) {
    if (!existsSync(join(dir, "git.exe"))) continue;
    candidates.push(resolve(dir, "..", "usr", "bin"), resolve(dir, "..", "bin"));
  }
  candidates.push("C:\\Program Files\\Git\\usr\\bin", "C:\\Program Files (x86)\\Git\\usr\\bin");
  for (const candidate of candidates) {
    if (!existsSync(join(candidate, "sh.exe"))) continue;
    process.env.PATH = `${candidate}${delimiter}${pathValue}`;
    return;
  }
}

export function isolateTestHome(prefix) {
  exposeGitShellOnWindowsPath();
  const realHome =
    process.env.CODEPILOT_REAL_HOME?.trim() ||
    process.env.USERPROFILE?.trim() ||
    process.env.HOME?.trim() ||
    homedir();
  process.env.CODEPILOT_REAL_HOME = realHome;
  const tempHome = mkdtempSync(join(tmpdir(), prefix));
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  process.env.CODEPILOT_HOME = tempHome;
  // Tests must not write the developer's OS keychain.
  process.env.CODEPILOT_KEYCHAIN = "off";
  return tempHome;
}
