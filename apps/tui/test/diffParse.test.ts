import { describe, expect, it } from "vitest";
import { hunkLines, parseGitDiff, parseGitHeader } from "../src/ui/diffParse.js";

const SAMPLE = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 line
+added one
+added two
-removed one
 context
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+brand new
+lines
diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
index 4444444..0000000
--- a/src/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-bye
-cruel world
`;

describe("parseGitHeader", () => {
  it("parses a standard header", () => {
    expect(parseGitHeader("diff --git a/src/x.ts b/src/x.ts")).toEqual({
      oldPath: "src/x.ts",
      newPath: "src/x.ts",
    });
  });
  it("returns null for non-headers", () => {
    expect(parseGitHeader("--- a/src/x.ts")).toBeNull();
  });
});

describe("parseGitDiff", () => {
  it("splits per-file sections with +/- counts", () => {
    const sections = parseGitDiff(SAMPLE);
    expect(sections).toHaveLength(3);
    expect(sections[0]).toMatchObject({
      path: "src/a.ts",
      added: 2,
      removed: 1,
    });
    expect(sections[1]).toMatchObject({
      path: "src/new.ts",
      added: 2,
      removed: 0,
      isNew: true,
    });
    expect(sections[2]).toMatchObject({
      path: "src/gone.ts",
      added: 0,
      removed: 2,
      isDeleted: true,
    });
  });
  it("does not count +++/--- header lines", () => {
    const [first] = parseGitDiff(SAMPLE);
    // +++/--- lines exist in the section; counted lines must exclude them.
    expect(first!.lines.some((l) => l.startsWith("+++"))).toBe(true);
    expect(first!.added).toBe(2);
  });
  it("returns empty for empty input", () => {
    expect(parseGitDiff("")).toEqual([]);
    expect(parseGitDiff("\n")).toEqual([]);
  });
  it("hunkLines strips file headers", () => {
    const [first] = parseGitDiff(SAMPLE);
    const hunks = hunkLines(first!);
    expect(hunks[0]).toMatch(/^@@/);
    expect(hunks.some((l) => l.startsWith("index"))).toBe(false);
  });
});
