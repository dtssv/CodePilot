import { describe, expect, it } from "vitest";
import { createCancelTree, signalAborted } from "../src/cancelTree.js";

describe("cancel tree", () => {
  it("aborts every descendant when the root aborts", () => {
    const root = createCancelTree();
    const child = root.child();
    const grandchild = child.child();
    root.abort();
    expect(root.signal.aborted).toBe(true);
    expect(child.signal.aborted).toBe(true);
    expect(grandchild.signal.aborted).toBe(true);
  });

  it("does not abort siblings when one child aborts", () => {
    const root = createCancelTree();
    const a = root.child();
    const b = root.child();
    a.abort();
    expect(a.signal.aborted).toBe(true);
    expect(b.signal.aborted).toBe(false);
    expect(root.signal.aborted).toBe(false);
  });

  it("starts aborted when the parent is already aborted", () => {
    const parent = new AbortController();
    parent.abort();
    const tree = createCancelTree(parent.signal);
    expect(tree.signal.aborted).toBe(true);
    expect(signalAborted(tree.signal)).toBe(true);
  });
});
