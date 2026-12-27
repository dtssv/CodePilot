// Row-height identity cache: rows are immutable, so identity + view inputs is
// a complete cache key. The tests pin the two contamination risks — view
// state and terminal width — plus the streaming-row caveat.

import { describe, expect, it } from "vitest";
import { rowHeight } from "../src/ui/app/helpers.js";
import type { Row } from "../src/ui/state.js";

function toolRow(resultLines: number): Row {
  return {
    kind: "tool",
    tool: {
      name: "bash",
      status: "ok",
      target: "ls",
      resultText: "x\n".repeat(resultLines),
      category: "bash",
      subagents: [],
    },
  } as Row;
}

function assistantRow(text: string): Row {
  return {
    kind: "assistant",
    msg: { id: "a", text, role: "assistant" },
  } as unknown as Row;
}

describe("rowHeight identity cache", () => {
  it("open and closed views of the same row keep distinct heights", () => {
    const row = toolRow(20);
    const open = rowHeight(row, 120, { open: true, focused: false });
    const closed = rowHeight(row, 120, { open: false, focused: false });
    expect(open).toBeGreaterThan(closed);
    // Repeated lookups in either order return the same distinct values —
    // a cache keyed without the view state would collapse one onto the other.
    expect(rowHeight(row, 120, { open: false, focused: false })).toBe(closed);
    expect(rowHeight(row, 120, { open: true, focused: false })).toBe(open);
  });

  it("width changes recompute rather than serve a stale height", () => {
    const row = assistantRow("a long line of prose that certainly wraps when the terminal gets narrow enough");
    const wide = rowHeight(row, 160, { open: true, focused: false });
    const narrow = rowHeight(row, 40, { open: true, focused: false });
    expect(narrow).toBeGreaterThan(wide);
    expect(rowHeight(row, 160, { open: true, focused: false })).toBe(wide);
  });

  it("focus padding does not leak into the unfocused height", () => {
    const row = assistantRow("short");
    const plain = rowHeight(row, 120, { open: true, focused: false });
    const focused = rowHeight(row, 120, { open: true, focused: true });
    expect(focused).toBe(plain + 1);
    expect(rowHeight(row, 120, { open: true, focused: false })).toBe(plain);
  });

  it("a fresh object with identical text is recomputed, not served from the old row", () => {
    const text = "streaming text that keeps growing";
    const first = assistantRow(text);
    const h1 = rowHeight(first, 120, { open: true, focused: false });
    const second = assistantRow(`${text}\nwith another line appended`);
    const h2 = rowHeight(second, 120, { open: true, focused: false });
    expect(h2).toBeGreaterThan(h1);
  });

  it("repeated lookups are referentially stable across a large corpus", () => {
    const rows = Array.from({ length: 200 }, (_, i) => assistantRow(`row ${i} `.repeat(20)));
    const firstPass = rows.map((r) => rowHeight(r, 100, { open: true, focused: false }));
    const secondPass = rows.map((r) => rowHeight(r, 100, { open: true, focused: false }));
    expect(secondPass).toEqual(firstPass);
  });
});
