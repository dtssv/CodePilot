import { describe, expect, it } from "vitest";
import {
  buildDiffModel,
  buildSideBySideRows,
  buildUnifiedRows,
  clampDiffFileIndex,
  cycleDiffFileIndex,
  diffFileIndexByPath,
  diffFileLabel,
  diffFileTags,
  diffTotals,
  inlineSpans,
  parseGitDiffModels,
  parseUnifiedPreview,
} from "../src/index.js";

describe("buildDiffModel", () => {
  it("marks an inline word change on paired lines", () => {
    const model = buildDiffModel("alpha beta\n", "alpha gamma\n", "a.ts");
    const removed = model.lines.find((l) => l.kind === "remove");
    const added = model.lines.find((l) => l.kind === "add");
    expect(removed?.spans.some((s) => s.kind === "del" && s.text.includes("beta"))).toBe(true);
    expect(added?.spans.some((s) => s.kind === "add" && s.text.includes("gamma"))).toBe(true);
    expect(model.added).toBe(1);
    expect(model.removed).toBe(1);
  });

  it("records a missing trailing newline", () => {
    const model = buildDiffModel("hello", "hello\n");
    expect(model.missingNewline).toBe(true);
    expect(model.lines.some((l) => l.kind === "meta" && l.text.includes("No newline"))).toBe(true);
  });

  it("refuses to render binary bodies as text", () => {
    const model = buildDiffModel("ok\0nope", "still\0bin");
    expect(model.binary).toBe(true);
    expect(model.lines[0]?.kind).toBe("meta");
  });

  it("keeps a rename path on the model", () => {
    const model = buildDiffModel("a\n", "a\n", "new.ts");
    expect(model.path).toBe("new.ts");
    expect(model.added).toBe(0);
  });
});

describe("parseUnifiedPreview", () => {
  it("paints inline spans on a paired removal and addition", () => {
    const model = parseUnifiedPreview("--- a/a.ts\n+++ b/a.ts\n@@\n-foo bar\n+foo baz\n");
    const added = model.lines.find((l) => l.kind === "add");
    expect(added?.spans.some((s) => s.kind === "add" && s.text.includes("baz"))).toBe(true);
  });
});

describe("inlineSpans", () => {
  it("splits shared prefixes from the changed token", () => {
    const spans = inlineSpans("foo bar", "foo baz");
    expect(spans.remove.some((s) => s.kind === "same" && s.text.includes("foo"))).toBe(true);
    expect(spans.add.some((s) => s.kind === "add" && s.text.includes("baz"))).toBe(true);
  });
});

const MULTI_DIFF = `diff --git a/src/old.ts b/src/new.ts
similarity index 80%
rename from src/old.ts
rename to src/new.ts
--- a/src/old.ts
+++ b/src/new.ts
@@ -1,2 +1,2 @@
-const name = "old";
+const name = "new";
 keep();
diff --git a/assets/logo.png b/assets/logo.png
index 1111111..2222222 100644
Binary files a/assets/logo.png and b/assets/logo.png differ
diff --git a/src/no-newline.ts b/src/no-newline.ts
--- a/src/no-newline.ts
+++ b/src/no-newline.ts
@@ -1 +1 @@
-export const x = 1;
\\ No newline at end of file
+export const x = 2;
\\ No newline at end of file
diff --git a/src/tail.ts b/src/tail.ts
--- a/src/tail.ts
+++ b/src/tail.ts
@@ -1,2 +1,2 @@
 line
-old tail
+new tail
`;

describe("parseGitDiffModels", () => {
  it("parses rename, binary, missing newline and multiple files", () => {
    const files = parseGitDiffModels(MULTI_DIFF);
    expect(files.map((f) => f.path)).toEqual(["src/new.ts", "assets/logo.png", "src/no-newline.ts", "src/tail.ts"]);
    expect(files[0]).toMatchObject({ path: "src/new.ts", oldPath: "src/old.ts", isRename: true, added: 1, removed: 1 });
    expect(files[0]!.lines.find((l) => l.kind === "remove")?.spans.some((s) => s.kind === "del" && s.text.includes("old"))).toBe(true);
    expect(files[0]!.lines.find((l) => l.kind === "add")?.spans.some((s) => s.kind === "add" && s.text.includes("new"))).toBe(true);
    expect(files[1]).toMatchObject({ binary: true, added: 0, removed: 0 });
    expect(files[1]!.lines[0]?.text).toBe("binary file");
    expect(files[2]!.missingNewline).toBe(true);
    expect(files[2]!.lines.some((l) => l.kind === "meta" && l.text.includes("No newline"))).toBe(true);
    expect(files[3]!.missingNewline).toBe(false);
    expect(files[3]!.lines.find((l) => l.kind === "context")).toMatchObject({ text: "line", oldNo: 1, newNo: 1 });
    expect(diffTotals(files)).toEqual({ added: 3, removed: 3 });
    expect(files.map(diffFileTags)).toEqual([["renamed"], ["binary"], ["no-newline"], []]);
  });

  it("snapshots the review model summary for large files", () => {
    const before = `${Array.from({ length: 4000 }, (_, i) => `line ${i}`).join("\n")}\n`;
    const after = before.replace("line 2000", "line 2000 changed");
    const model = parseGitDiffModels(`diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n@@ -1,4000 +1,4000 @@\n-prefix\n+prefix changed\n`) ?? [];
    // Full buildDiffModel snapshot summary (large body, one changed line).
    const big = buildDiffModel(before, after, "big.txt");
    expect({ added: big.added, removed: big.removed, count: big.lines.length, head: big.lines.slice(0, 3), tail: big.lines.slice(-3) }).toMatchSnapshot();
    expect(model).toHaveLength(1);
  });

  it("snapshots side-by-side and unified rendering rows", () => {
    const files = parseGitDiffModels(MULTI_DIFF);
    const rename = files[0]!;
    expect(buildUnifiedRows(rename).slice(0, 4)).toMatchSnapshot();
    expect(buildSideBySideRows(rename)).toMatchSnapshot();
    expect(buildSideBySideRows(files[1]!)).toMatchSnapshot();
  });

  it("navigates multiple files and clamps/cycles indices", () => {
    const files = parseGitDiffModels(MULTI_DIFF);
    expect(diffFileIndexByPath(files, "src/new.ts")).toBe(0);
    expect(diffFileIndexByPath(files, "src/old.ts")).toBe(0);
    expect(diffFileIndexByPath(files, "missing")).toBe(-1);
    expect(cycleDiffFileIndex(0, -1, 4)).toBe(3);
    expect(cycleDiffFileIndex(3, 1, 4)).toBe(0);
    expect(cycleDiffFileIndex(0, 1, 0)).toBe(0);
    expect(clampDiffFileIndex(-5, 4)).toBe(0);
    expect(clampDiffFileIndex(99, 4)).toBe(3);
    expect(clampDiffFileIndex(2, 0)).toBe(0);
    expect(diffFileLabel(files[0]!)).toBe("src/old.ts → src/new.ts");
    expect(diffFileLabel(files[1]!)).toBe("assets/logo.png");
  });
});
