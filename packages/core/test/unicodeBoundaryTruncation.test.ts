// Unit-count caps must not split surrogate pairs: a trailing high surrogate
// is half of an astral character, renders as mojibake, and is invalid Unicode
// on the wire. Read-line truncation, the streaming line buffer, and grep's
// spill head all cut at the character boundary instead.

import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { readFileTool } from "@codepilot/tools/read_file.js";
import { grepTool } from "@codepilot/tools/grep.js";
import { sliceWithinCap } from "@codepilot/tools/_shared.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";

function makeCtx(cwd: string): ToolContext {
  return {
    cwd,
    artifact: async () => "art_test",
    readArtifact: async () => "",
  } as unknown as ToolContext;
}

function hasLone(s: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(s) || /(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
}

describe("sliceWithinCap", () => {
  it("drops a trailing high surrogate the cap cut in half", () => {
    // "x🎉" is 3 units; cap 2 lands mid-pair
    expect(sliceWithinCap("x🎉y", 2)).toBe("x");
    expect(sliceWithinCap("x🎉y", 3)).toBe("x🎉");
    expect(sliceWithinCap("abc", 5)).toBe("abc");
    expect(sliceWithinCap("ab🎉", 3)).toBe("ab");
  });
});

describe("read_file long-line truncation", () => {
  it("mixed-width long lines truncate without lone surrogates", async () => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ub-"));
    writeFileSync(join(cwd, "big.txt"), "x🎉".repeat(1400) + "\n");
    const r = await readFileTool.execute({ path: "big.txt" }, makeCtx(cwd));
    expect(hasLone(r.content)).toBe(false);
    expect(r.content).toContain("chars truncated");
  });

  it("pure-emoji long lines truncate without lone surrogates", async () => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ub-"));
    writeFileSync(join(cwd, "big.txt"), "🎉".repeat(3000) + "\n");
    const r = await readFileTool.execute({ path: "big.txt" }, makeCtx(cwd));
    expect(hasLone(r.content)).toBe(false);
  });
});

describe("grep spill head", () => {
  it("the head preview of a huge match set has no lone surrogates", async () => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ub-"));
    // many matching lines heavy in astral characters, forcing a spill whose
    // head cut lands mid-pair for at least some widths
    const lines: string[] = [];
    for (let i = 0; i < 400; i++) lines.push(`hit-${i}-` + "x🎉".repeat(30));
    writeFileSync(join(cwd, "many.txt"), lines.join("\n") + "\n");
    const r = await grepTool.execute(
      { pattern: "hit-", path: cwd, output_mode: "content" },
      makeCtx(cwd),
    );
    expect(hasLone(r.content)).toBe(false);
  });
});
