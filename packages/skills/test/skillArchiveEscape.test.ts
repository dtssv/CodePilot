// Post-extraction symlink escape scan, direct unit evidence: extractor path
// sanitization is uneven across platforms (p7zip zip-slip CVE history), so
// the scan must reject any tree where a symlink resolves outside the dest.

import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { assertNoEscapingSymlinks } from "@codepilot/skills/skillArchive.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function setup() {
  const base = mkdtempSync(join(tmpdir(), "cp-skill-esc-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

describe("assertNoEscapingSymlinks", () => {
  it("rejects a symlink pointing outside the extraction target", async () => {
    const base = setup();
    const dest = join(base, "dest");
    mkdirSync(dest);
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "loot.txt"), "x");
    symlinkSync(outside, join(dest, "esc"));
    await expect(assertNoEscapingSymlinks(dest)).rejects.toThrow(/links outside/);
  });

  it("rejects a nested symlink escape several levels down", async () => {
    const base = setup();
    const dest = join(base, "dest");
    mkdirSync(join(dest, "a", "b"), { recursive: true });
    symlinkSync(join(base), join(dest, "a", "b", "esc"));
    await expect(assertNoEscapingSymlinks(dest)).rejects.toThrow(/links outside/);
  });

  it("accepts inside-dest symlinks", async () => {
    const base = setup();
    const dest = join(base, "dest");
    mkdirSync(join(dest, "inner"), { recursive: true });
    writeFileSync(join(dest, "inner", "f.txt"), "x");
    symlinkSync(join(dest, "inner"), join(dest, "ok-link"));
    await assertNoEscapingSymlinks(dest);
  });

  it("accepts a plain tree with no symlinks", async () => {
    const base = setup();
    const dest = join(base, "dest");
    mkdirSync(join(dest, "sub"), { recursive: true });
    writeFileSync(join(dest, "sub", "SKILL.md"), "---");
    await assertNoEscapingSymlinks(dest);
  });

  it("counterfactual: without the scan the escaping symlink shape is invisible", async () => {
    const base = setup();
    const dest = join(base, "dest");
    mkdirSync(dest);
    symlinkSync(join(base), join(dest, "esc"));
    // Nothing in the tree itself reveals the escape — only resolution does.
    // This is exactly why a lexical-only check would be vacuous.
    const { lstatSync } = await import("node:fs");
    expect(lstatSync(join(dest, "esc")).isSymbolicLink()).toBe(true);
    await expect(assertNoEscapingSymlinks(dest)).rejects.toThrow();
  });
});
