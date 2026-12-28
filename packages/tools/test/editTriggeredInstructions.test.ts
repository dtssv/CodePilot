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
import { unsurfacedInstructionsNotice } from "../src/shared.js";
import { readFileTool } from "../src/readFile.js";
import { applyPatchTool } from "../src/applyPatch.js";
import { writeFileTool } from "../src/writeFile.js";
import { editFileTool } from "../src/editFile.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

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
  return {
    root,
    sub,
    target,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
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
      const state = makeSessionState([join(realpathSync.native(root), "AGENTS.md")]);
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

  it("does not surface nested instructions from an untrusted project", async () => {
    const previous = process.env.CODEPILOT_PROJECT_TRUST;
    delete process.env.CODEPILOT_PROJECT_TRUST;
    const { target, cleanup } = setup();
    try {
      const ctx = { consumeUnsurfacedInstructions: makeSessionState([]) };
      expect(await unsurfacedInstructionsNotice(target, ctx)).toBe("");
    } finally {
      if (previous === undefined) delete process.env.CODEPILOT_PROJECT_TRUST;
      else process.env.CODEPILOT_PROJECT_TRUST = previous;
      cleanup();
    }
  });

  it("surfaces nested instructions when a subdirectory file is read", async () => {
    const { root, target, cleanup } = setup();
    try {
      const state = makeSessionState([join(realpathSync.native(root), "AGENTS.md")]);
      const ctx = {
        cwd: root,
        artifact: async () => "art",
        readArtifact: async () => "",
        consumeUnsurfacedInstructions: state,
      } as ToolContext;
      const first = await readFileTool.execute({ path: target }, ctx);
      expect(first.content).toContain("PKG RULES: use tabs, never spaces.");
      expect(first.content).not.toContain("ROOT RULES");
      const second = await readFileTool.execute({ path: target }, ctx);
      expect(second.content).not.toContain("PKG RULES");
    } finally {
      cleanup();
    }
  });

  it("surfaces nested instructions when write_file creates a subdirectory file", async () => {
    const { root, target, cleanup } = setup();
    try {
      const state = makeSessionState([join(realpathSync.native(root), "AGENTS.md")]);
      const ctx = {
        cwd: root,
        artifact: async () => "art",
        readArtifact: async () => "",
        consumeUnsurfacedInstructions: state,
      } as ToolContext;
      const result = await writeFileTool.execute({ path: "pkg/sub/new.ts", content: "export const y = 1;\n" }, ctx);
      expect(result.isError).not.toBe(true);
      expect(result.content).toContain("PKG RULES: use tabs, never spaces.");
      const again = await writeFileTool.execute({ path: "pkg/sub/newer.ts", content: "export const z = 1;\n" }, ctx);
      expect(again.content).not.toContain("PKG RULES");
    } finally {
      cleanup();
    }
  });

  it("surfaces nested instructions when edit_file edits a subdirectory file", async () => {
    const { root, target, cleanup } = setup();
    try {
      const state = makeSessionState([join(realpathSync.native(root), "AGENTS.md")]);
      const ctx = {
        cwd: root,
        artifact: async () => "art",
        readArtifact: async () => "",
        consumeUnsurfacedInstructions: state,
      } as ToolContext;
      const result = await editFileTool.execute(
        {
          path: "pkg/sub/file.ts",
          search: "export const x = 1;",
          replace: "export const x = 2;",
        },
        ctx,
      );
      expect(result.isError).not.toBe(true);
      expect(result.content).toContain("PKG RULES: use tabs, never spaces.");
    } finally {
      cleanup();
    }
  });

  it("surfaces nested instructions when apply_patch edits a subdirectory file", async () => {
    const { root, target, cleanup } = setup();
    try {
      const state = makeSessionState([join(realpathSync.native(root), "AGENTS.md")]);
      const ctx = {
        cwd: root,
        artifact: async () => "art",
        readArtifact: async () => "",
        consumeUnsurfacedInstructions: state,
      } as ToolContext;
      const result = await applyPatchTool.execute(
        {
          patch: "*** Begin Patch\n*** Update File: pkg/sub/file.ts\n@@\n-export const x = 1;\n+export const x = 2;\n*** End Patch\n",
        },
        ctx,
      );
      expect(result.isError).not.toBe(true);
      expect(result.content).toContain("PKG RULES: use tabs, never spaces.");
    } finally {
      cleanup();
    }
  });

  it("honours the configured instruction budget and reports truncation", async () => {
    const { root, target, cleanup } = setup();
    try {
      writeFileSync(join(root, "pkg", "AGENTS.md"), `PKG RULES: ${"x".repeat(400)}`);
      const state = makeSessionState([join(realpathSync.native(root), "AGENTS.md")]);
      const notice = await unsurfacedInstructionsNotice(target, {
        consumeUnsurfacedInstructions: state,
        config: { memory: { instructionsMaxBytes: 80 } },
      });
      expect(notice).toContain("capped at 80 bytes");
      expect(notice).toContain("read");
    } finally {
      cleanup();
    }
  });

  it("a sibling file in the same governed subtree does not re-inject (dedupe is per-file, once-only)", async () => {
    const { root, sub, target, cleanup } = setup();
    try {
      const state = makeSessionState([join(realpathSync.native(root), "AGENTS.md")]);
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
