import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  getUserConfigPath,
  getRepoConfigPath,
  getManagedConfigPath,
  MANAGED_LOCK_KEYS,
} from "@codepilot/paths/configPaths.js";

/**
 * The vitest guard inside getUserConfigPath keys off process.env.VITEST,
 * which the runner always sets — these tests exercise the guarded behavior
 * directly by steering CODEPILOT_HOME / CODEPILOT_REAL_HOME.
 */

describe("getUserConfigPath", () => {
  const saved: Record<string, string | undefined> = {};
  const KEYS = ["CODEPILOT_HOME", "CODEPILOT_REAL_HOME"] as const;

  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
    }
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("resolves <home>/.codepilot/config.json under the isolated test home", () => {
    const home = process.env.CODEPILOT_HOME;
    expect(home).toBeTruthy();
    expect(getUserConfigPath()).toBe(join(home as string, ".codepilot", "config.json"));
  });

  it("throws when CODEPILOT_HOME is unset under vitest", () => {
    delete process.env.CODEPILOT_HOME;
    expect(() => getUserConfigPath()).toThrow(/CODEPILOT_HOME/);
  });

  it("throws when the override points back at the real user home", () => {
    const real = mkdtempSync(join(tmpdir(), "cp-realhome-"));
    try {
      process.env.CODEPILOT_REAL_HOME = real;
      process.env.CODEPILOT_HOME = real;
      expect(() => getUserConfigPath()).toThrow(/real user directory/);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });

  it("treats differing path spellings of the same directory as the real home", () => {
    const real = mkdtempSync(join(tmpdir(), "cp-realhome-"));
    try {
      process.env.CODEPILOT_REAL_HOME = real;
      // resolve() normalization must collapse the redundant segments before
      // the comparison — a textual compare would miss this alias.
      process.env.CODEPILOT_HOME = join(real, "sub", "..");
      expect(() => getUserConfigPath()).toThrow(/real user directory/);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });

  it("accepts a temp home distinct from the real home", () => {
    const real = mkdtempSync(join(tmpdir(), "cp-realhome-"));
    const fake = mkdtempSync(join(tmpdir(), "cp-fakehome-"));
    try {
      process.env.CODEPILOT_REAL_HOME = real;
      process.env.CODEPILOT_HOME = fake;
      expect(getUserConfigPath()).toBe(join(fake, ".codepilot", "config.json"));
    } finally {
      rmSync(real, { recursive: true, force: true });
      rmSync(fake, { recursive: true, force: true });
    }
  });

  if (process.platform === "win32") {
    it("compares case-insensitively on win32", () => {
      const real = mkdtempSync(join(tmpdir(), "cp-realhome-"));
      try {
        process.env.CODEPILOT_REAL_HOME = real;
        process.env.CODEPILOT_HOME = resolve(real).toUpperCase();
        expect(() => getUserConfigPath()).toThrow(/real user directory/);
      } finally {
        rmSync(real, { recursive: true, force: true });
      }
    });
  }
});

describe("getRepoConfigPath", () => {
  it("joins the repo root with .codepilot/config.json", () => {
    const cwd = join(resolve("/"), "some", "repo");
    expect(getRepoConfigPath(cwd)).toBe(join(cwd, ".codepilot", "config.json"));
  });
});

describe("getManagedConfigPath", () => {
  const savedOverride = process.env.CODEPILOT_MANAGED_CONFIG;

  afterEach(() => {
    if (savedOverride === undefined) delete process.env.CODEPILOT_MANAGED_CONFIG;
    else process.env.CODEPILOT_MANAGED_CONFIG = savedOverride;
  });

  it("honors the CODEPILOT_MANAGED_CONFIG override verbatim", () => {
    process.env.CODEPILOT_MANAGED_CONFIG = join(tmpdir(), "mdm-override.json");
    expect(getManagedConfigPath()).toBe(join(tmpdir(), "mdm-override.json"));
  });

  it("falls back to the platform default when no override is set", () => {
    delete process.env.CODEPILOT_MANAGED_CONFIG;
    const p = getManagedConfigPath();
    if (process.platform === "win32") {
      expect(p).toBe(
        join(process.env.PROGRAMDATA ?? "C:\\ProgramData", "CodePilot", "managed.json"),
      );
    } else if (process.platform === "darwin") {
      expect(p).toBe("/Library/Application Support/CodePilot/managed.json");
    } else {
      expect(p).toBe("/etc/codepilot/managed.json");
    }
  });
});

describe("MANAGED_LOCK_KEYS", () => {
  it("locks exactly the policy-critical keys", () => {
    expect([...MANAGED_LOCK_KEYS].sort()).toEqual(
      ["mcpAllowedServers", "permissionMode", "provider", "sandbox"].sort(),
    );
  });
});
