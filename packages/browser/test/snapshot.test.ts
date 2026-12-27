import { describe, expect, test } from "vitest";
import { renderSnapshotText } from "../src/snapshot.js";
import type { RefRecord } from "../src/refs.js";
import type { SnapshotNode } from "../src/types.js";

function node(partial: Partial<SnapshotNode> & Pick<SnapshotNode, "role" | "name" | "backendKey">): SnapshotNode {
  return { tag: "div", depth: 0, ...partial };
}

function refFor(n: SnapshotNode, ref: string): RefRecord {
  return { ...n, ref, generation: 1, frame: "main" };
}

describe("renderSnapshotText", () => {
  test("renders nodes as indented lines with model-facing refs", () => {
    const nodes = [
      node({
        role: "heading",
        name: "fixture login",
        backendKey: "k1",
        depth: 0,
      }),
      node({
        role: "textbox",
        name: "user",
        backendKey: "k2",
        depth: 1,
        tag: "input",
      }),
      node({
        role: "button",
        name: "sign in",
        backendKey: "k3",
        depth: 1,
        tag: "button",
      }),
    ];
    const refs = nodes.map((n, i) => refFor(n, `e${i + 1}`));
    const { text } = renderSnapshotText(nodes, refs, 20_000);
    expect(text).toContain('heading "fixture login" [e1]');
    expect(text).toContain('textbox "user" [e2]');
    expect(text).toContain('button "sign in" [e3]');
    expect(text).not.toContain("k1");
    expect(text).not.toContain("backendKey");
  });

  test("indents by depth so the tree shape is legible", () => {
    const nodes = [node({ role: "heading", name: "top", backendKey: "k1", depth: 0 }), node({ role: "button", name: "nested", backendKey: "k2", depth: 2 })];
    const refs = nodes.map((n, i) => refFor(n, `e${i + 1}`));
    const { text } = renderSnapshotText(nodes, refs, 20_000);
    const lines = text.split("\n");
    const nested = lines.find((l) => l.includes("nested"))!;
    expect(nested.startsWith("  ".repeat(2))).toBe(true);
  });

  test("truncates over-budget text keeping head and tail", () => {
    const nodes = Array.from({ length: 200 }, (_, i) =>
      node({
        role: "button",
        name: `button number ${i} with a reasonably long accessible name`,
        backendKey: `k${i}`,
        depth: 0,
      }),
    );
    const refs = nodes.map((n, i) => refFor(n, `e${i + 1}`));
    const { text, truncated } = renderSnapshotText(nodes, refs, 2000);
    expect(truncated).toBe(true);
    expect(text.length).toBeLessThanOrEqual(2200);
    expect(text).toContain("button number 0");
    expect(text).toContain("button number 199");
    expect(text).toMatch(/omitted|elided|truncated/i);
  });

  test("under-budget text is not marked truncated", () => {
    const nodes = [node({ role: "button", name: "ok", backendKey: "k1", depth: 0 })];
    const refs = [refFor(nodes[0]!, "e1")];
    const { truncated } = renderSnapshotText(nodes, refs, 20_000);
    expect(truncated).toBe(false);
  });
});
