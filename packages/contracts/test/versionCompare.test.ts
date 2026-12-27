// Update-decision version comparison: the comparator decides whether users
// get prompted to upgrade, so its edge semantics are pinned exactly once at
// the shared implementation both updaters consume.

import { describe, expect, it } from "vitest";
import { compareVersions, normalizeVersion } from "@codepilot/contracts/versionCompare.js";

describe("normalizeVersion", () => {
  it("strips the release-tag v prefix and whitespace", () => {
    expect(normalizeVersion("v1.2.3")).toBe("1.2.3");
    expect(normalizeVersion("  V2.0.0 ")).toBe("2.0.0");
    expect(normalizeVersion("1.2.3")).toBe("1.2.3");
  });
});

describe("compareVersions", () => {
  it("orders dotted numeric releases numerically, not lexically", () => {
    // Lexical comparison would order "10" before "9"; numeric comparison keeps
    // version ordering semantic.
    expect(compareVersions("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareVersions("1.9.0", "1.10.0")).toBeLessThan(0);
  });

  it("treats missing trailing segments as zero", () => {
    expect(compareVersions("1.2", "1.2.0")).toBe(0);
    expect(compareVersions("1.2.1", "1.2")).toBeGreaterThan(0);
  });

  it("ignores the release-tag v prefix on either side", () => {
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("v1.2.4", "1.2.3")).toBeGreaterThan(0);
  });

  it("compares pre-release segments numerically when both numeric", () => {
    expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.10")).toBeLessThan(0);
  });

  it("falls back to lexical comparison for non-numeric segments", () => {
    expect(compareVersions("1.0.0-beta", "1.0.0-alpha")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-alpha", "1.0.0-alpha")).toBe(0);
  });

  it("handles build metadata separators without crashing", () => {
    expect(compareVersions("1.0.0+build5", "1.0.0+build4")).toBeGreaterThan(0);
  });

  it("equal versions compare zero regardless of padding", () => {
    expect(compareVersions("2.0.0", "2.0.0")).toBe(0);
    expect(compareVersions("v2.0", "2.0.0")).toBe(0);
  });
});
