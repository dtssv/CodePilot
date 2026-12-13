// Case-only renames on case-insensitive filesystems: source and destination
// are the same file, so the existence gate must not refuse the move, the
// content write must not destroy the file, and the directory entry must end
// up with the requested spelling.

import { mkdtempSync, realpathSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { applyPatchTool } from "@codepilot/tools/apply_patch.js";
import { FileObservationStore } from "@codepilot/workspace/fsObservation.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";

function makeCtx(cwd: string): ToolContext {
  const store = new FileObservationStore();
  return {
    cwd,
    artifact: async () => "art_test",
    readArtifact: async () => "",
    observeFile: (p: string, s: never, h: string) => store.observe(p, s, h),
    checkFileFresh: (p: string, s: never, h: string, opts: never) => store.checkFresh(p, s, h, opts),
    reobserveFile: (p: string, s: never, h: string) => store.reobserveAfterWrite(p, s, h),
  } as unknown as ToolContext;
}

function patch(updatePath: string, moveTo: string | null, oldText: string, newText: string): string {
  const move = moveTo ? `*** Move to: ${moveTo}\n` : "";
  return `*** Begin Patch\n*** Update File: ${updatePath}\n${move}@@\n-${oldText}\n+${newText}\n*** End Patch`;
}

describe("apply_patch case-only rename", () => {
  it("renames Foo.ts to foo.ts preserving content and updating the entry case", async () => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "casepatch-"));
    writeFileSync(join(cwd, "FooBar.ts"), "before\nrest\n");
    const r = await applyPatchTool.execute(
      { patch: patch("FooBar.ts", "fooBar.ts", "before", "after") },
      makeCtx(cwd),
    );
    expect(r.isError).not.toBe(true);
    const entries = readdirSync(cwd).filter((e) => e.toLowerCase() === "foobar.ts");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toBe("fooBar.ts");
    expect(readFileSync(join(cwd, entries[0]!), "utf8")).toBe("after\nrest\n");
    expect(r.content).toContain("moved");
  });

  it("renames without content edits (empty-context noop is still a move)", async () => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "casepatch-"));
    writeFileSync(join(cwd, "README.md"), "hello\n");
    const r = await applyPatchTool.execute(
      { patch: patch("README.md", "Readme.md", "hello", "hello") },
      makeCtx(cwd),
    );
    expect(r.isError).not.toBe(true);
    const entries = readdirSync(cwd);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toBe("Readme.md");
    expect(readFileSync(join(cwd, entries[0]!), "utf8")).toBe("hello\n");
  });

  it("still refuses a move onto a genuinely different existing file", async () => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "casepatch-"));
    writeFileSync(join(cwd, "a.ts"), "aaa\n");
    writeFileSync(join(cwd, "b.ts"), "bbb\n");
    const r = await applyPatchTool.execute(
      { patch: patch("a.ts", "b.ts", "aaa", "ccc") },
      makeCtx(cwd),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain("already exists");
    expect(readFileSync(join(cwd, "b.ts"), "utf8")).toBe("bbb\n");
    expect(existsSync(join(cwd, "a.ts"))).toBe(true);
  });
});
