// Tree labels: append-only bookmark resolution, tree integration, summary
// payload shape, and picker row display.

import { describe, expect, it } from "vitest";
import { buildBranchTree } from "@codepilot/session-store/treePath.js";
import { summarizeBranchEvent, buildBranchRows } from "@codepilot/session-store/branchTreeView.js";
import type { Event } from "../src/types.js";

function msg(text: string, nodeId: string, parent?: string): Event {
  return {
    type: "message",
    id: `m-${nodeId}`,
    role: "user",
    content: [{ type: "text", text }],
    nodeId,
    treeParent: parent,
  } as unknown as Event;
}

function labelEvent(targetNodeId: string, label: string | undefined, nodeId: string, parent?: string): Event {
  return { type: "label", targetNodeId, label, nodeId, treeParent: parent } as unknown as Event;
}

describe("label resolution in the branch tree", () => {
  it("attaches bookmarks to their target nodes", () => {
    const events = [
      msg("root", "n1"),
      msg("work", "n2", "n1"),
      labelEvent("n1", "the start", "n3", "n2"),
    ];
    const tree = buildBranchTree(events);
    expect(tree.nodes.get("n1")!.label).toBe("the start");
    expect(tree.nodes.get("n2")!.label).toBeUndefined();
  });

  it("last write wins and a clear event removes the bookmark", () => {
    const events = [
      msg("root", "n1"),
      labelEvent("n1", "first", "n2", "n1"),
      labelEvent("n1", "second", "n3", "n2"),
      labelEvent("n1", undefined, "n4", "n3"),
    ];
    expect(buildBranchTree(events).nodes.get("n1")!.label).toBeUndefined();
    const kept = buildBranchTree(events.slice(0, 3));
    expect(kept.nodes.get("n1")!.label).toBe("second");
  });

  it("ignores labels targeting nodes that do not exist", () => {
    const events = [msg("root", "n1"), labelEvent("n99", "ghost", "n2", "n1")];
    const tree = buildBranchTree(events);
    expect(tree.nodes.get("n1")!.label).toBeUndefined();
  });
});

describe("label summaries and picker rows", () => {
  it("summarizes label events as bookkeeping with the bookmark text", () => {
    const ev = labelEvent("n1", "checkpoint", "n2", "n1");
    const s = summarizeBranchEvent(ev, "n2", "n1", 1);
    expect(s.category).toBe("bookkeeping");
    expect(s.text).toContain("checkpoint");
    const cleared = summarizeBranchEvent(labelEvent("n1", undefined, "n3", "n2"), "n3", "n2", 2);
    expect(cleared.text).toContain("cleared");
  });

  it("carries userLabel into the summary and the picker row", () => {
    const s = summarizeBranchEvent(msg("hello", "n1"), "n1", undefined, 0, "start here");
    expect(s.userLabel).toBe("start here");
    const rows = buildBranchRows([s], { mode: "all" });
    expect(rows[0]!.label).toContain("[start here]");
    expect(rows[0]!.label).toContain("hello");
  });

  it("renders rows without bookmarks exactly as before", () => {
    const s = summarizeBranchEvent(msg("plain", "n1"), "n1", undefined, 0);
    expect(s.userLabel).toBeUndefined();
    const rows = buildBranchRows([s], { mode: "all" });
    expect(rows[0]!.label).not.toContain("[");
  });
});
