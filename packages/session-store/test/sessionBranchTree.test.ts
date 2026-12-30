import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { buildBranchPath, buildBranchTree, normalizeCompactionKeepFrom, selectBranchLeaf } from "@codepilot/session-store/treePath.js";

function event(type: string, nodeId?: string, treeParent?: string | null): Event {
  return {
    type,
    ...(nodeId ? { nodeId } : {}),
    ...(treeParent !== undefined ? { treeParent } : {}),
  } as Event;
}

describe("session branch tree derivation", () => {
  it("chains legacy events linearly by file order", () => {
    const events = [event("message"), event("tool_call"), event("tool_result")];
    const tree = buildBranchTree(events);
    expect(tree.order).toEqual(["legacy:0", "legacy:1", "legacy:2"]);
    expect(tree.nodes.get("legacy:1")?.parentId).toBe("legacy:0");
    expect(buildBranchPath(events)).toEqual(events);
  });

  it("treats an explicit null tree parent as a root even after earlier events", () => {
    const events = [event("message", "n1"), event("message", "n2", "n1"), event("rewind", "n3", null), event("message", "n4", "n3")];
    const tree = buildBranchTree(events);
    expect(tree.nodes.get("n3")?.parentId).toBeUndefined();
    expect(buildBranchPath(events, "n4").map((e) => e.nodeId)).toEqual(["n3", "n4"]);
  });

  it("keeps a subtree reachable when its parent is missing from a torn log", () => {
    const events = [event("message", "n1"), event("message", "n2", "missing"), event("message", "n3", "n2")];
    const tree = buildBranchTree(events);
    expect(tree.roots).toEqual(["n1", "n2"]);
    expect(buildBranchPath(events, "n3").map((e) => e.nodeId)).toEqual(["n2", "n3"]);
  });

  it("repairs duplicate node ids and dangling parents into a linear chain", () => {
    const events: Event[] = [
      event("message", "n1"),
      event("message", "n2", "n1"),
      // A re-persisted event carrying its old node metadata: duplicate id.
      event("compaction", "n2", "n1"),
      // The writer then chained the next line off the node id it had allocated.
      event("message", "n4", "n3"),
    ];
    const tree = buildBranchTree(events);
    expect(buildBranchPath(events).map((e) => e.nodeId)).toEqual(["n1", "n2", "n2", "n4"]);
    expect(tree.nodes.get("n4")?.parentId).toBe("n2#2");
  });

  it("remaps legacy compaction keepFrom indexes written against a broken branch path", () => {
    const events: Event[] = [
      event("message", "n1"),
      event("message", "n2", "n1"),
      event("compaction", "n2", "n1"),
      event("message", "n4", "n3"),
      { type: "compaction", kind: "summary", summary: "s", keepFrom: 0, nodeId: "n5", treeParent: "n4" } as Event,
    ];
    const path = buildBranchPath(events);
    expect(path).toHaveLength(5);
    const normalized = normalizeCompactionKeepFrom(events, path);
    const boundary = normalized[4] as Extract<Event, { type: "compaction" }>;
    expect(boundary.keepFrom).toBe(3);
  });

  it("uses the legacy leaf override only when the log has no durable navigation fact", () => {
    const base = [event("message", "n1"), event("message", "n2", "n1"), event("message", "n3", "n1")];
    expect(selectBranchLeaf(base, "n2")).toBe("n2");
    const navigated = [
      ...base,
      {
        type: "branch",
        toNodeId: "n1",
        nodeId: "n4",
        treeParent: "n1",
      } as Event,
    ];
    expect(selectBranchLeaf(navigated, "n2")).toBe("n4");
    const rewound = [
      ...base,
      {
        type: "rewind",
        toMessageId: "m",
        files: false,
        nodeId: "n4",
        treeParent: "n1",
      } as Event,
    ];
    expect(selectBranchLeaf(rewound, "n2")).toBe("n4");
  });
});
