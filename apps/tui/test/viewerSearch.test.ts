import { describe, expect, it } from "vitest";
import { matchLines, matchRows, nextMatch } from "../src/ui/ToolViewer.js";
import type { ToolRow } from "../src/ui/state.js";

const tool = (over: Partial<ToolRow>): ToolRow =>
  ({
    id: "t",
    name: "bash",
    category: "bash",
    status: "ok",
    input: {},
    ...over,
  }) as ToolRow;

describe("viewer search", () => {
  it("matches rows by label/subject/name case-insensitively", () => {
    const tools = [
      tool({ id: "1", input: { command: "npm test" } }),
      tool({
        id: "2",
        name: "read_file",
        category: "read",
        input: { path: "src/auth.ts" },
      }),
      tool({ id: "3", input: { command: "git status" } }),
    ];
    expect(matchRows(tools, "AUTH")).toEqual([1]);
    expect(matchRows(tools, "npm")).toEqual([0]);
    expect(matchRows(tools, "")).toEqual([]);
  });
  it("matches detail lines", () => {
    const lines = [{ text: "alpha" }, { text: "beta gamma" }, { text: "ALPHA again" }];
    expect(matchLines(lines, "alpha")).toEqual([0, 2]);
  });
  it("nextMatch wraps in both directions", () => {
    expect(nextMatch([2, 5, 9], 5, 1)).toBe(9);
    expect(nextMatch([2, 5, 9], 9, 1)).toBe(2);
    expect(nextMatch([2, 5, 9], 2, -1)).toBe(9);
    expect(nextMatch([2, 5, 9], 5, -1)).toBe(2);
    expect(nextMatch([], 0, 1)).toBeUndefined();
  });
});
