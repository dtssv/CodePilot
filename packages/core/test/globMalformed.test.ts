// Malformed glob patterns surface as parameter-naming error results in both
// glob and grep — never as uncaught regex SyntaxErrors escaping the tool,
// never as silent empty results the model cannot distinguish from a true
// empty match set.

import { mkdtempSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { globTool } from "@codepilot/tools/glob.js";
import { grepTool } from "@codepilot/tools/grep.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";

function fixture(): { ctx: ToolContext } {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "gmf-"));
  writeFileSync(join(cwd, "a.ts"), "needle\n");
  return { ctx: { cwd } as unknown as ToolContext };
}

describe("malformed glob reporting", () => {
  for (const bad of ["[", "[z-a]", "[!"]) {
    it(`glob names the pattern parameter for ${JSON.stringify(bad)}`, async () => {
      const { ctx } = fixture();
      const r = await globTool.execute({ pattern: bad }, ctx);
      expect(r.isError).toBe(true);
      expect(r.content).toContain("malformed glob pattern");
      expect(r.content).toContain("pattern parameter");
    });

    it(`grep names the include parameter for ${JSON.stringify(bad)}`, async () => {
      const { ctx } = fixture();
      const r = await grepTool.execute({ pattern: "needle", include: bad }, ctx);
      expect(r.isError).toBe(true);
      expect(r.content).toContain("malformed include glob");
      expect(r.content).toContain("include parameter");
    });
  }

  it("valid character classes still match", async () => {
    const { ctx } = fixture();
    const r = await globTool.execute({ pattern: "[a].ts" }, ctx);
    expect(r.isError).not.toBe(true);
    expect(r.content).toContain("a.ts");
  });

  it("brace patterns are unaffected by validation", async () => {
    const { ctx } = fixture();
    const r = await globTool.execute({ pattern: "*.{ts,tsx}" }, ctx);
    expect(r.isError).not.toBe(true);
  });
});
