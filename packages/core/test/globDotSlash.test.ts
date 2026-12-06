// Leading "./" in glob and grep-include patterns: no backend's candidate
// paths ever contain "/./", so unstripped the pattern silently matches
// nothing (pi #12020 shipped the same fix). Normalized once at tool entry
// so the rg pass-through and the JS walker stay consistent.

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { globTool } from "../src/tools/glob.js";
import { grepTool } from "../src/tools/grep.js";
import { stripLeadingDotSlash } from "../src/tools/_shared.js";
import type { ToolContext } from "../src/tools/types.js";

function fixture(): { cwd: string; ctx: ToolContext } {
  const cwd = mkdtempSync(join(tmpdir(), "dotslash-"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "foo.ts"), "needle-here\n");
  writeFileSync(join(cwd, "bar.ts"), "needle-here\n");
  return { cwd, ctx: { cwd } as unknown as ToolContext };
}

describe("stripLeadingDotSlash", () => {
  it("strips single and repeated leading ./", () => {
    expect(stripLeadingDotSlash("./src/*.ts")).toBe("src/*.ts");
    expect(stripLeadingDotSlash("././src/*.ts")).toBe("src/*.ts");
  });

  it("preserves a leading negation", () => {
    expect(stripLeadingDotSlash("!./src/*.ts")).toBe("!src/*.ts");
  });

  it("leaves plain and interior-dot patterns untouched", () => {
    expect(stripLeadingDotSlash("src/*.ts")).toBe("src/*.ts");
    expect(stripLeadingDotSlash("a/./b")).toBe("a/./b");
  });
});

describe("glob with a leading ./", () => {
  it("matches exactly like the undecorated pattern", async () => {
    const { ctx } = fixture();
    const plain = await globTool.execute({ pattern: "src/*.ts" }, ctx);
    const dotted = await globTool.execute({ pattern: "./src/*.ts" }, ctx);
    expect(dotted.content).not.toBe("(no matches)");
    expect(dotted.content).toBe(plain.content);
    expect(dotted.content).toContain("src/foo.ts");
  });

  it("does not overmatch sibling files outside the dotted directory", async () => {
    const { ctx } = fixture();
    const dotted = await globTool.execute({ pattern: "./src/*.ts" }, ctx);
    expect(dotted.content).not.toContain("bar.ts");
  });
});

describe("grep include with a leading ./", () => {
  it("scopes content search to the dotted directory", async () => {
    const { ctx } = fixture();
    const r = await grepTool.execute(
      { pattern: "needle-here", include: "./src/*.ts", output_mode: "files_with_matches" },
      ctx,
    );
    expect(r.content).toContain("src/foo.ts");
    expect(r.content).not.toContain("bar.ts");
  });
});
