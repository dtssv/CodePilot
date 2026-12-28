/** Build the Windows sandbox helper (Go, CGO disabled) for one architecture. */

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { REPO_ROOT, log } from "./_util.mjs";

export function goToolchainAvailable() {
  const probe = spawnSync("go", ["version"], { stdio: "pipe" });
  return probe.status === 0;
}

/** @param {string} arch */
export function windowsJobObjectHelperName(arch) {
  return `codepilot-jobobject-win-${arch === "arm64" ? "arm64" : "x64"}.exe`;
}

/**
 * Compile the jobobject helper for `arch` into `outPath` (GOOS=windows,
 * CGO_ENABLED=0 so Go cross-compiles from any packaging host).
 * @param {string} arch
 * @param {string} outPath
 */
export function buildWindowsJobObjectHelper(arch, outPath) {
  const goarch = arch === "arm64" ? "arm64" : "amd64";
  const helperSrc = join(REPO_ROOT, "packages", "sandbox", "helpers", "jobobject");
  const result = spawnSync("go", ["build", "-o", outPath, "."], {
    cwd: helperSrc,
    stdio: "inherit",
    env: { ...process.env, GOOS: "windows", GOARCH: goarch, CGO_ENABLED: "0" },
  });
  if (result.status !== 0) {
    throw new Error(`jobobject helper build failed for windows/${goarch} (exit ${result.status ?? "spawn error"})`);
  }
  log(`jobobject helper ready: ${outPath}`);
  return outPath;
}
