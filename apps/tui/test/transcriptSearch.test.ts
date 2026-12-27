import { describe, expect, it } from "vitest";
import { rowSearchText, searchRows } from "../src/ui/transcriptSearch.js";
import type { Row } from "../src/ui/state.js";

function userRow(text: string, id = "u1"): Row {
  return { kind: "user", id, text };
}
function assistantRow(text: string): Row {
  return { kind: "assistant", msg: { id: "a1", role: "assistant", text } };
}
const keys = ["k0", "k1", "k2", "k3", "k4"];

describe("rowSearchText", () => {
  it("extracts user and assistant text", () => {
    expect(rowSearchText(userRow("hello world"))).toBe("hello world");
    expect(rowSearchText(assistantRow("the answer"))).toBe("the answer");
  });

  it("includes errors and system notices", () => {
    expect(
      rowSearchText({
        kind: "error",
        message: "boom",
        recoverable: false,
        at: 0,
      }),
    ).toBe("boom");
    expect(
      rowSearchText({
        kind: "system_notice",
        id: "n",
        noticeKind: "x",
        text: "notice here",
        at: 0,
      }),
    ).toBe("notice here");
  });

  it("excludes tool rows (noise-dominated)", () => {
    const tool = { kind: "tool", tool: { name: "bash" } } as unknown as Row;
    expect(rowSearchText(tool)).toBe("");
  });
});

describe("searchRows", () => {
  const rows: Row[] = [
    userRow("how do I configure eslint?"),
    assistantRow("You configure eslint with a config file."),
    userRow("thanks"),
    assistantRow("ESLint flat config is the modern way."),
    { kind: "error", message: "eslint crashed", recoverable: true, at: 0 },
  ];

  it("finds matches across row kinds in chronological order", () => {
    const m = searchRows(rows, keys, "eslint");
    expect(m.length).toBe(4);
    expect(m[0]!.rowIndex).toBe(0);
    expect(m[3]!.rowIndex).toBe(4);
  });

  it("is case-insensitive", () => {
    expect(searchRows(rows, keys, "ESLINT").length).toBe(4);
  });

  it("returns empty for blank or absent queries", () => {
    expect(searchRows(rows, keys, "  ")).toEqual([]);
    expect(searchRows(rows, keys, "nonexistent-term")).toEqual([]);
  });

  it("produces a context snippet around the first hit", () => {
    const m = searchRows(rows, keys, "flat config");
    expect(m[0]!.snippet).toContain("flat config");
  });

  it("anchors each match to the row key for viewport jumps", () => {
    const m = searchRows(rows, keys, "thanks");
    expect(m[0]!.key).toBe("k2");
  });
});
