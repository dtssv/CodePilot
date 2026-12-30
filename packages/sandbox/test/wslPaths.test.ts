import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertPathAllowed,
  resolveHostPath,
  resolveSandbox,
  sensitivePathHit,
  winPathToWsl,
  wslMountToHostPath,
} from "../src/sandbox.js";

describe("WSL mount path translation", () => {
  it("translates /mnt/<drive> paths only on win32", () => {
    expect(wslMountToHostPath("/mnt/c/Users/bob/repo", "win32")).toBe("C:\\Users\\bob\\repo");
    expect(wslMountToHostPath("/mnt/d", "win32")).toBe("D:\\");
    expect(wslMountToHostPath("/mnt/c/Users/bob", "linux")).toBe("/mnt/c/Users/bob");
    expect(wslMountToHostPath("/etc/hosts", "win32")).toBe("/etc/hosts");
  });

  it.runIf(process.platform === "win32")("resolves a WSL project-tmp write inside its Windows host root", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-wslpath-"));
    try {
      const policy = resolveSandbox({ mode: "workspace-write" }, cwd);
      const hostTmpFile = join(policy.privateTmpDir, "ext.sql");
      const wslTmpFile = winPathToWsl(hostTmpFile);
      expect(wslTmpFile.startsWith("/mnt/")).toBe(true);
      expect(assertPathAllowed(wslTmpFile, "write", policy, cwd)).toEqual({ ok: true });
      expect(sensitivePathHit(wslTmpFile, "write", cwd)).toBeNull();
      expect(resolveHostPath(wslTmpFile)).toBe(resolve(hostTmpFile));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("still blocks another project's ~/.codepilot tmp through the WSL mount form", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-wslpath-other-"));
    try {
      const other = join(homedir(), ".codepilot", "projects", "some-other-project", "tmp", "secret.txt");
      const wslOther = winPathToWsl(other);
      expect(sensitivePathHit(wslOther, "write", cwd)).not.toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
