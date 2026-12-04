import { describe, expect, it } from "vitest";
import { flattenSessionTree, hasAnyLineage } from "../src/ui/sessionTree.js";

const N = (id: string, updatedAt: number, forkedFromId?: string) => ({ id, updatedAt, ...(forkedFromId ? { forkedFromId } : {}) });

describe("flattenSessionTree", () => {
  it("nests children under parents with continuation prefixes", () => {
    const rows = flattenSessionTree([
      N("root", 100),
      N("child", 200, "root"),
      N("grand", 300, "child"),
    ]);
    expect(rows.map((r) => r.item.id)).toEqual(["root", "child", "grand"]);
    expect(rows[0]!.prefix).toBe("");
    expect(rows[1]!.prefix).toBe("   └─ ");
    expect(rows[2]!.prefix).toBe("      └─ ");
  });

  it("sibling branches get continuation lines", () => {
    const rows = flattenSessionTree([
      N("root", 100),
      N("a", 200, "root"),
      N("b", 300, "root"),
    ]);
    const a = rows.find((r) => r.item.id === "a")!;
    const b = rows.find((r) => r.item.id === "b")!;
    // b is newer → sorted first, not last → ├─ ; a is last → └─
    expect(rows.map((r) => r.item.id)).toEqual(["root", "b", "a"]);
    expect(b.prefix).toBe("   ├─ ");
    expect(a.prefix).toBe("   └─ ");
  });

  it("subtree activity floats the root group", () => {
    const rows = flattenSessionTree([
      N("old-root", 500),
      N("other", 400),
      N("buzzing-child", 900, "old-root"),
    ]);
    expect(rows[0]!.item.id).toBe("old-root");
    expect(rows[1]!.item.id).toBe("buzzing-child");
    expect(rows[2]!.item.id).toBe("other");
  });

  it("orphaned nodes become roots instead of vanishing", () => {
    const rows = flattenSessionTree([
      N("child", 200, "deleted-parent"),
      N("plain", 100),
    ]);
    expect(rows.map((r) => r.item.id).sort()).toEqual(["child", "plain"]);
    expect(rows.find((r) => r.item.id === "child")!.prefix).toBe("");
  });

  it("lineage cycles cannot hide sessions", () => {
    const rows = flattenSessionTree([
      N("x", 100, "y"),
      N("y", 200, "x"),
      N("z", 50),
    ]);
    const ids = rows.map((r) => r.item.id);
    expect(ids).toContain("x");
    expect(ids).toContain("y");
    expect(ids).toContain("z");
    expect(ids.length).toBe(3);
  });

  it("hasAnyLineage gates the tree ordering", () => {
    expect(hasAnyLineage([N("a", 1), N("b", 2)])).toBe(false);
    expect(hasAnyLineage([N("a", 1), N("b", 2, "a")])).toBe(true);
  });
});
