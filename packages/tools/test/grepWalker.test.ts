import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compileLiteralPattern,
  emptyWalkerNotes,
  escapeRegExp,
  formatWalkerLimitFooter,
  walk,
  walkCounts,
  walkFiles,
} from "@codepilot/tools/grepWalker.js";

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "cp-grep-walker-"));
  mkdirSync(join(root, "src", "nested"), { recursive: true });
  mkdirSync(join(root, "node_modules", "ignored"), { recursive: true });
  writeFileSync(join(root, "src", "a.txt"), "before\nalpha one\nafter\n", "utf8");
  writeFileSync(join(root, "src", "nested", "b.ts"), "alpha two\nplain\nalpha three\n", "utf8");
  writeFileSync(join(root, "node_modules", "ignored", "c.txt"), "alpha ignored\n", "utf8");
  return root;
}

describe("grep walker backend", () => {
  it("escapes literal patterns and preserves explicit case-insensitive markers", () => {
    expect(escapeRegExp("a+b?")).toBe("a\\+b\\?");
    const compiled = compileLiteralPattern("(?i)a+b?", true);
    if ("error" in compiled) throw new Error(compiled.error);
    expect(compiled.re.test("A+B?")).toBe(true);
    expect(compiled.forRipgrep).toBe("a+b?");
  });

  it("walks matching whole files while skipping ignored directories", async () => {
    const root = fixture();
    const out: string[] = [];
    const notes = emptyWalkerNotes();
    await walkFiles(root, root, /alpha/, null, out, 10, 0, false, notes);
    expect(out).toContain("src/a.txt");
    expect(out).toContain("src/nested/b.ts");
    expect(out).not.toContain("node_modules/ignored/c.txt");
    expect(formatWalkerLimitFooter(notes)).toBeNull();
  });

  it("counts matching lines per file and honors include filters", async () => {
    const root = fixture();
    const out: { file: string; count: number }[] = [];
    await walkCounts(root, root, /alpha/, (rel) => rel.endsWith(".ts"), out, 10, 0);
    expect(out).toEqual([{ file: "src/nested/b.ts", count: 2 }]);
  });

  it("returns bounded context windows for line matches", async () => {
    const root = fixture();
    const out: Array<{ file: string; line: number; text: string }> = [];
    await walk(root, root, /alpha one/, null, 1, out, 10, 0);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ file: "src/a.txt", line: 1 });
    expect(out[0]!.text).toBe("before\nalpha one\nafter");
  });

  it("records result caps instead of walking unboundedly", async () => {
    const root = fixture();
    const out: string[] = [];
    const notes = emptyWalkerNotes();
    await walkFiles(root, root, /alpha/, null, out, 1, 0, false, notes);
    expect(out).toHaveLength(1);
    expect(notes.hitResultCap).toBe(true);
    expect(formatWalkerLimitFooter(notes)).toContain("result cap reached");
  });

  it("skips oversized files and reports the cap", async () => {
    const root = fixture();
    writeFileSync(join(root, "src", "large.txt"), `alpha${"x".repeat(2 * 1024 * 1024)}`, "utf8");
    const out: string[] = [];
    const notes = emptyWalkerNotes();
    await walkFiles(root, root, /alpha/, null, out, 20, 0, false, notes);
    expect(out).not.toContain("src/large.txt");
    expect(notes.skippedLargeFiles).toBe(1);
    expect(formatWalkerLimitFooter(notes)).toContain("skipped 1 files");
  });
});
