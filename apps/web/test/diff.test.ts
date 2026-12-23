// The change view model derived from file-mutating tool calls.

import { describe, expect, it } from "vitest";

import { fileChangeFromManifest, fileChangeFromToolCall, isFileMutation } from "../src/state/diff.js";

describe("isFileMutation", () => {
  it("covers the write tools and nothing else", () => {
    for (const t of ["write_file", "edit_file", "apply_patch", "notebook_edit", "image_gen"]) {
      expect(isFileMutation(t)).toBe(true);
    }
    for (const t of ["read_file", "bash", "grep", "task"]) {
      expect(isFileMutation(t)).toBe(false);
    }
  });
});

describe("fileChangeFromToolCall", () => {
  it("renders write_file as an all-additions hunk", () => {
    const change = fileChangeFromToolCall("write_file", {
      path: "src/a.ts",
      content: "line one\nline two",
    })!;
    expect(change.path).toBe("src/a.ts");
    expect(change.operation).toBe("write");
    expect(change.added).toBe(2);
    expect(change.removed).toBe(0);
    expect(change.hunks[0]?.lines.map((l) => l.kind)).toEqual(["add", "add"]);
  });

  it("renders a single search/replace edit as removals then additions", () => {
    const change = fileChangeFromToolCall("edit_file", {
      path: "src/b.ts",
      search: "const a = 1;",
      replace: "const a = 2;\nconst b = 3;",
    })!;
    expect(change.operation).toBe("edit");
    expect(change.removed).toBe(1);
    expect(change.added).toBe(2);
    expect(change.hunks).toHaveLength(1);
    expect(change.hunks[0]?.label).toBeUndefined();
    expect(change.hunks[0]?.lines.map((l) => l.kind)).toEqual([
      "remove",
      "add",
      "add",
    ]);
  });

  it("labels each hunk in multi-edit mode", () => {
    const change = fileChangeFromToolCall("edit_file", {
      path: "src/c.ts",
      edits: [
        { search: "a", replace: "A" },
        { search: "b", replace: "B" },
      ],
    })!;
    expect(change.hunks.map((h) => h.label)).toEqual(["edit 1 of 2", "edit 2 of 2"]);
    expect(change.added).toBe(2);
    expect(change.removed).toBe(2);
  });

  it("flags global and regex edits, which change what the diff means", () => {
    const change = fileChangeFromToolCall("edit_file", {
      path: "src/d.ts",
      search: "foo",
      replace: "bar",
      global_replace: true,
      regex: true,
    })!;
    const meta = change.hunks[0]?.lines.find((l) => l.kind === "meta");
    expect(meta?.text).toBe("every occurrence, regex search");
  });

  it("truncates a huge payload instead of rendering thousands of rows", () => {
    const content = Array.from({ length: 900 }, (_, i) => `line ${i}`).join("\n");
    const change = fileChangeFromToolCall("write_file", { path: "big.txt", content })!;
    expect(change.truncated).toBe(true);
    expect(change.added).toBe(900);
    const lines = change.hunks[0]!.lines;
    expect(lines.length).toBeLessThan(450);
    expect(lines[lines.length - 1]).toMatchObject({ kind: "meta" });
    expect(lines[lines.length - 1]?.text).toMatch(/500 more line/);
  });

  it("lists files and +/- lines from an apply_patch body", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/e.ts",
      "@@",
      "-old",
      "+new",
      "*** Add File: src/f.ts",
      "+hello",
      "*** End Patch",
    ].join("\n");
    const change = fileChangeFromToolCall("apply_patch", { patch })!;
    expect(change.path).toBe("src/e.ts, +src/f.ts");
    expect(change.operation).toBe("patch");
    expect(change.added).toBe(2);
    expect(change.removed).toBe(1);
    expect(change.hunks[0]?.lines.some((l) => l.kind === "meta" && l.text.includes("Update File"))).toBe(true);
    const nb = fileChangeFromToolCall("notebook_edit", { notebook_path: "n.ipynb" })!;
    expect(nb.path).toBe("n.ipynb");
  });

  it("returns null rather than throwing on unusable input", () => {
    expect(fileChangeFromToolCall("bash", { command: "ls" })).toBeNull();
    expect(fileChangeFromToolCall("write_file", null)).toBeNull();
    expect(fileChangeFromToolCall("write_file", { content: "x" })).toBeNull();
 // edit_file with neither `search` nor `edits` cannot be rendered.
    expect(fileChangeFromToolCall("edit_file", { path: "a.ts" })).toBeNull();
  });
});

describe("fileChangeFromManifest", () => {
  it("renders a single entry exactly like the direct tool call", () => {
    const change = fileChangeFromManifest([
      { tool: "write_file", input: { path: "src/a.ts", content: "one\ntwo" } },
    ])!;
    expect(change.path).toBe("src/a.ts");
    expect(change.operation).toBe("write");
    expect(change.added).toBe(2);
  });

  it("merges several files into one composite change with per-file hunks", () => {
    const change = fileChangeFromManifest([
      { tool: "write_file", input: { path: "docs/a.md", content: "aaa" } },
      { tool: "edit_file", input: { path: "src/b.ts", search: "x", replace: "y\nz" } },
    ])!;
    expect(change.path).toBe("docs/a.md, src/b.ts");
    expect(change.operation).toBe("patch");
    expect(change.added).toBe(3);
    expect(change.removed).toBe(1);
    // every hunk carries its file so the reader can attribute lines
    const labels = change.hunks.map((h) => h.label ?? "");
    expect(labels.some((l) => l.includes("docs/a.md"))).toBe(true);
    expect(labels.some((l) => l.includes("src/b.ts"))).toBe(true);
  });

  it("keeps write operation when every entry is a write", () => {
    const change = fileChangeFromManifest([
      { tool: "write_file", input: { path: "a.txt", content: "1" } },
      { tool: "write_file", input: { path: "b.txt", content: "2" } },
    ])!;
    expect(change.operation).toBe("write");
  });

  it("keeps both hunks when the same file is written twice", () => {
    const change = fileChangeFromManifest([
      { tool: "write_file", input: { path: "a.txt", content: "1" } },
      { tool: "write_file", input: { path: "a.txt", content: "2" } },
    ])!;
    expect(change.path).toBe("a.txt");
    expect(change.hunks.length).toBe(2);
  });

  it("drops entries whose input does not yield a change", () => {
    const change = fileChangeFromManifest([
      { tool: "write_file", input: null },
      { tool: "write_file", input: { path: "a.txt", content: "1" } },
    ])!;
    expect(change.path).toBe("a.txt");
  });

  it("returns null when nothing is renderable", () => {
    expect(fileChangeFromManifest([])).toBeNull();
    expect(
      fileChangeFromManifest([{ tool: "write_file", input: null }]),
    ).toBeNull();
  });
});
