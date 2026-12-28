// win32-jobobject backend: host-side selection/wrap/report logic. The helper
// binary does not exist yet (its implementation is Windows-runner work), so
// every test here exercises logic through environment composition — platform
// stub, USERPROFILE redirect, a fake helper file — never the real job object.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  detectSandboxBackend,
  detectSandboxEnforcement,
  jobObjectLauncherPath,
  materializeEmbeddedJobObject,
  resetSandboxBackendCache,
} from "@codepilot/sandbox/backend.js";
import { backendCapabilities } from "@codepilot/sandbox/capabilityMatrix.js";
import { wrapCommand } from "@codepilot/sandbox/wrap.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const originalUserprofile = process.env.USERPROFILE;
// Captured before any platform stub: whether this test runs on a real
// Windows host decides if the WSL fallback ordering is exercisable at all.
const realPlatform = process.platform;

/** The launcher probe deliberately builds forward-slash paths (valid for
 * every Windows file API), so path equality here is separator-insensitive. */
const fwd = (p: string): string => p.replaceAll("\\", "/");

/** True when this host genuinely answers the WSL bubblewrap probe. On such a
 * host detection correctly prefers wsl-bwrap, and the jobobject fallback
 * ordering is untestable — no test-side composition can hide a System32
 * wsl.exe from the spawn search order. */
function hostWslBwrapPresent(): boolean {
  if (realPlatform !== "win32") return false;
  try {
    execFileSync("wsl.exe", ["-e", "bwrap", "--version"], {
      stdio: ["ignore", "ignore", "ignore"],
      // Cold VM boot dominates; probing here once keeps the skip decision
      // consistent with what real detection will find.
      timeout: 25_000,
    });
    return true;
  } catch {
    return false;
  }
}

function stubPlatform(value: string): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

function installFakeHelper(home: string): string {
  const helperPath = join(home, ".codepilot", "bin", "codepilot-jobobject.exe");
  mkdirSync(join(home, ".codepilot", "bin"), { recursive: true });
  writeFileSync(helperPath, "fake");
  return helperPath;
}

describe("win32-jobobject backend", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cp-winhome-"));
    stubPlatform("win32");
    process.env.USERPROFILE = home;
    resetSandboxBackendCache();
  });
  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
    if (originalUserprofile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserprofile;
    resetSandboxBackendCache();
    rmSync(home, { recursive: true, force: true });
  });

  it("probe resolves the helper below the user bin directory", () => {
    expect(jobObjectLauncherPath()).toBeNull();
    const helper = installFakeHelper(process.env.USERPROFILE!);
    resetSandboxBackendCache();
    expect(fwd(jobObjectLauncherPath() ?? "")).toBe(fwd(helper));
  });

  it("probe without USERPROFILE falls back to the system-wide install path only", () => {
    delete process.env.USERPROFILE;
    resetSandboxBackendCache();
    // No home-scoped candidate is probed at all; the machine-wide path does
    // not exist on this host, so the probe comes up empty.
    expect(jobObjectLauncherPath()).toBeNull();
  });

  it("materializes an embedded helper into the user bin directory", () => {
    const embedded = join(home, "embedded-helper.exe");
    writeFileSync(embedded, "helper-bytes");
    const target = materializeEmbeddedJobObject(embedded, home);
    expect(target).toBeTruthy();
    expect(fwd(target ?? "")).toBe(fwd(join(home, ".codepilot", "bin", "codepilot-jobobject.exe")));
    expect(readFileSync(target!, "utf8")).toBe("helper-bytes");

    // Existing installs are preserved even if the embedded copy changes.
    writeFileSync(embedded, "updated-bytes");
    expect(fwd(materializeEmbeddedJobObject(embedded, home) ?? "")).toBe(fwd(target!));
    expect(readFileSync(target!, "utf8")).toBe("helper-bytes");
  });

  it("materialization is fail-soft when no embedded helper or home is present", () => {
    expect(materializeEmbeddedJobObject(null, home)).toBeNull();
    expect(materializeEmbeddedJobObject(join(home, "missing.exe"), home)).toBeNull();
    expect(materializeEmbeddedJobObject(join(home, "embedded.exe"), "")).toBeNull();
  });

  it("detection selects win32-jobobject on win32 when no WSL bwrap answers", (ctx) => {
    if (hostWslBwrapPresent()) return ctx.skip();
    installFakeHelper(process.env.USERPROFILE!);
    resetSandboxBackendCache();
    expect(detectSandboxBackend()).toBe("win32-jobobject");
  });

  it("never selects the backend off win32 even with a helper present", () => {
    const helper = installFakeHelper(process.env.USERPROFILE!);
    void helper;
    stubPlatform("darwin");
    resetSandboxBackendCache();
    expect(jobObjectLauncherPath()).toBeNull();
    expect(detectSandboxBackend()).not.toBe("win32-jobobject");
  });

  it("binary-adjacent helper wins over the user bin dir — extract-and-run layout", () => {
    // The helper shipped next to the executable is the strongest binding: it
    // traveled with this exact binary, so it wins even when a user-bin copy
    // also exists. Covers extract-and-run and custom-prefix installs.
    const binDir = join(home, "extracted");
    mkdirSync(binDir, { recursive: true });
    const adjacent = join(binDir, "codepilot-jobobject.exe");
    writeFileSync(adjacent, "fake");
    installFakeHelper(process.env.USERPROFILE!);
    const originalExecPath = Object.getOwnPropertyDescriptor(process, "execPath");
    Object.defineProperty(process, "execPath", {
      value: join(binDir, "codepilot.exe"),
      configurable: true,
    });
    try {
      resetSandboxBackendCache();
      expect(fwd(jobObjectLauncherPath() ?? "")).toBe(fwd(adjacent));
    } finally {
      if (originalExecPath) Object.defineProperty(process, "execPath", originalExecPath);
    }
  });

  it("reports partial enforcement with filesystem and network honestly missing", () => {
    const report = detectSandboxEnforcement("win32-jobobject");
    expect(report.enforcement).toBe("partial");
    expect(report.missing).toContain("filesystem-write");
    expect(report.missing).toContain("network-namespace");
  });

  it("the capability matrix agrees: nothing but process lifecycle is enforced", () => {
    const caps = backendCapabilities("win32-jobobject");
    expect(caps.filesystem).toBe("none");
    expect(caps.network).toBe("none");
    expect(caps.credentialMasking).toBe("none");
    expect(caps.degradations.length).toBeGreaterThan(0);
  });

  it("default policy REFUSES win32 execution — filesystem confinement cannot be claimed", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-winproj-"));
    const policy = resolveSandbox(undefined, cwd);
    const wrapped = wrapCommand("echo hi & dir", policy, {
      backend: "win32-jobobject",
    });
    // The honest contract: a job object binds process lifetime but confines
    // nothing — claiming sandboxed here was the lie the matrix documented and
    // the fail-closed gate now refuses to tell.
    expect(wrapped.sandboxed).toBe(false);
    expect(wrapped.command).toContain("exit 126");
    expect(wrapped.command).toContain("cannot enforce");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("allow-unsandboxed still rides the helper for lifecycle value but NEVER claims confinement", () => {
    const helper = installFakeHelper(process.env.USERPROFILE!);
    resetSandboxBackendCache();
    const cwd = mkdtempSync(join(tmpdir(), "cp-winproj-"));
    const policy = resolveSandbox({ fallback: "allow-unsandboxed" }, cwd);
    const wrapped = wrapCommand("echo hi & dir", policy, {
      backend: "win32-jobobject",
    });
    expect(wrapped.sandboxed).toBe(false);
    expect(wrapped.backend).toBe("win32-jobobject");
    expect(fwd(wrapped.shell ?? "")).toBe(fwd(helper));
    expect(wrapped.shellArgs).toEqual(["--"]);
    expect(wrapped.warning).toMatch(/cannot confine filesystem writes/);
    // Metacharacters pass through unescaped: the command is one argv element,
    // so no shell ever re-parses it.
    expect(wrapped.command).toBe("echo hi & dir");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("wrap fails closed when the helper vanishes between probe and wrap", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-winproj-"));
    const policy = resolveSandbox({ fallback: "allow-unsandboxed" }, cwd);
    const wrapped = wrapCommand("echo hi", policy, {
      backend: "win32-jobobject",
    });
    expect(wrapped.sandboxed).toBe(false);
    // Backend identity stays honest — win32-jobobject IS what wrapped the
    // command; it is the confinement claim that must never be made. Reporting
    // "none" would erase the diagnostic.
    expect(wrapped.backend).toBe("win32-jobobject");
    expect(wrapped.command).not.toContain("exit 126");
    expect(wrapped.warning).toBeTruthy();
    rmSync(cwd, { recursive: true, force: true });
  });
});
