import { describe, expect, it } from "vitest";
import { fileChangeFromManifest, fileChangeFromToolCall } from "../src/state/diff.js";
import { fileChangeForPath } from "../src/state/fileDiffs.js";
import type { Row } from "../src/state/rows.js";

function toolRow(id: string, name: string, input: unknown, change: ReturnType<typeof fileChangeFromToolCall>, status: "ok" | "error" = "ok"): Row {
  return {
    kind: "tool",
    at: 1,
    tool: { id, name, status, input, change },
  };
}

describe("fileChangeForPath", () => {
  it("merges every mutation of one file across path spellings", () => {
    const cwd = "C:\\repo";
    const rows: Row[] = [
      toolRow("w", "write_file", { path: "src/a.ts", content: "one\ntwo" }, fileChangeFromToolCall("write_file", { path: "src/a.ts", content: "one\ntwo" })),
      toolRow(
        "e",
        "edit_file",
        { path: "./src\\a.ts", search: "two", replace: "TWO\nthree" },
        fileChangeFromToolCall("edit_file", { path: "./src\\a.ts", search: "two", replace: "TWO\nthree" }),
      ),
      toolRow(
        "bad",
        "edit_file",
        { path: "src/a.ts", search: "x", replace: "y" },
        fileChangeFromToolCall("edit_file", { path: "src/a.ts", search: "x", replace: "y" }),
        "error",
      ),
    ];
    const change = fileChangeForPath(rows, "C:\\repo\\src\\a.ts", cwd)!;
    expect(change.path).toBe("src/a.ts");
    expect(change.hunks).toHaveLength(2);
    expect(change.added).toBe(4);
    expect(change.removed).toBe(1);
    expect(change.hunks[1]?.lines.map((l) => l.kind)).toEqual(["remove", "add", "add"]);
  });

  it("extracts the per-file hunks of a multi-file code_mode manifest", () => {
    const manifest = fileChangeFromManifest([
      { tool: "write_file", input: { path: "docs/a.md", content: "aaa" } },
      { tool: "edit_file", input: { path: "src/b.ts", search: "x", replace: "y" } },
    ])!;
    const rows: Row[] = [toolRow("m", "code_mode", {}, manifest)];
    const b = fileChangeForPath(rows, "src/b.ts", "/repo")!;
    expect(b.path).toBe("src/b.ts");
    expect(b.added).toBe(1);
    expect(b.removed).toBe(1);
    expect(b.hunks).toHaveLength(1);
    expect(b.hunks[0]?.lines.map((l) => l.text)).toEqual(["x", "y"]);
  });

  it("splits a multi-file apply_patch into independent per-file diffs", () => {
    const patch = ["*** Begin Patch", "*** Update File: src/e.ts", "@@", "-old", "+new", "*** Add File: src/f.ts", "+hello", "*** End Patch"].join("\n");
    const change = fileChangeFromToolCall("apply_patch", { patch });
    const rows: Row[] = [toolRow("p", "apply_patch", { patch }, change)];
    const f = fileChangeForPath(rows, "src/f.ts", "/repo")!;
    expect(f.added).toBe(1);
    expect(f.removed).toBe(0);
    expect(f.hunks[0]?.lines.some((l) => l.kind === "add" && l.text === "hello")).toBe(true);
    expect(f.hunks[0]?.lines.some((l) => l.text === "old")).toBe(false);
  });

  it("returns null when the loaded rows have no diff details for the path", () => {
    const rows: Row[] = [
      toolRow("t", "bash", { command: "echo x" }, null),
    ];
    expect(fileChangeForPath(rows, "old.md", "/repo")).toBeNull();
  });
});
