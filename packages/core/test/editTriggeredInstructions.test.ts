// Editing into a deeper subtree surfaces its instruction files exactly
// once — the governance the model never saw at startup arrives attached to
// the mutation that proves work is happening there. Layers at or above the
// session cwd are never re-injected (startup chain dedupe).
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unsurfacedInstructionsNotice } from "@codepilot/tools/_shared.js";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "cp-editinstr-"));
  // Sessions run in repos: governance discovery is repo-scoped — the upward
  // walk's ceiling is the git toplevel, so a bare temp dir would not walk at
  // all. Initialise one to mirror production reality.
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  writeFileSync(join(root, "AGENTS.md"), "ROOT RULES: always be truthful.");
  const sub = join(root, "pkg", "sub");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(root, "pkg", "AGENTS.md"), "PKG RULES: use tabs, never spaces.");
  const target = join(sub, "file.ts");
  writeFileSync(target, "export const x = 1;\n");
  return { root, sub, target, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Mirror of the session wiring in agent-tools.ts: startup-chain diff +
 * once-only injection. Reimplemented here at the harness seam because the
 * wiring closure is internal to ctx assembly; the contract under test is
 * the same one the session fulfils. */
function makeSessionState(startupPaths: string[]) {
  const startup = new Set(startupPaths);
  const injected = new Set<string>();
  return async (paths: string[]): Promise<string[]> => {
    const fresh: string[] = [];
    for (const p of paths) {
      if (startup.has(p) || injected.has(p)) continue;
      injected.add(p);
      fresh.push(p);
    }
    return fresh;
  };
}

describe("edit-triggered deeper-subtree instruction injection", () => {
  it("surfaces deeper-subtree instructions exactly once and never the startup layer", async () => {
    const { root, target, cleanup } = setup();
    try {
      // Startup walk from the root loaded only root-level AGENTS.md. The
      // walk realpaths its start (macOS /var→/private/var), so layer sources
      // are canonical — the harness startup set must canonicalise identically,
      // exactly as the session wiring does by construction.
      const state = makeSessionState([join(realpathSync(root), "AGENTS.md")]);
      const ctx = { consumeUnsurfacedInstructions: state };

      const first = await unsurfacedInstructionsNotice(target, ctx);
      expect(first).toContain("SYSTEM NOTICE");
      expect(first).toContain("PKG RULES: use tabs, never spaces.");
      expect(first).not.toContain("ROOT RULES");

      // Second edit in the same subtree: nothing new — repetition impossible.
      const second = await unsurfacedInstructionsNotice(target, ctx);
      expect(second).toBe("");
    } finally {
      cleanup();
    }
  });

  it("is silent when no instruction files govern the subtree", async () => {
    const bare = mkdtempSync(join(tmpdir(), "cp-editinstr-bare-"));
    try {
      const target = join(bare, "file.ts");
      writeFileSync(target, "x");
      const ctx = { consumeUnsurfacedInstructions: makeSessionState([]) };
      expect(await unsurfacedInstructionsNotice(target, ctx)).toBe("");
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it("is silent without the session callback (minimal contexts: feature off, not error)", async () => {
    const { target, cleanup } = setup();
    try {
      expect(await unsurfacedInstructionsNotice(target, {})).toBe("");
    } finally {
      cleanup();
    }
  });

  it("a sibling file in the same governed subtree does not re-inject (dedupe is per-file, once-only)", async () => {
    const { root, sub, target, cleanup } = setup();
    try {
      const state = makeSessionState([join(realpathSync(root), "AGENTS.md")]);
      const ctx = { consumeUnsurfacedInstructions: state };
      const first = await unsurfacedInstructionsNotice(target, ctx);
      expect(first).toContain("PKG RULES");
      const sibling = join(sub, "other.ts");
      writeFileSync(sibling, "y");
      expect(await unsurfacedInstructionsNotice(sibling, ctx)).toBe("");
    } finally {
      cleanup();
    }
  });
});
