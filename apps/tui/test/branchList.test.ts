// Branch-list normalization: local-tree rows follow active-chain order, RPC
// rows follow file order, and bookmarks filter from either transport.

import { describe, expect, it } from "vitest";
import { faceify } from "./sessionFake.js";
import { rowsFromLocalTree, rowsFromRpcPayload, resolveBranchRows } from "../src/ui/app/branchList.js";
import type { Event } from "@codepilot/core";

function msg(role: string, text: string): Event {
  return {
    type: "message",
    role,
    content: [{ type: "text", text }],
  } as unknown as Event;
}

describe("rowsFromLocalTree", () => {
  it("takes the last cap entries of the active chain with labels inline", () => {
    const nodes = new Map();
    const order: string[] = [];
    for (let i = 1; i <= 35; i++) {
      const id = `n${i}`;
      order.push(id);
      nodes.set(id, {
        id,
        event: msg("user", `text ${i}`),
        ...(i === 34 ? { label: "marked" } : {}),
      });
    }
    const rows = rowsFromLocalTree({ order, nodes });
    expect(rows).toHaveLength(30);
    expect(rows[0]!.id).toBe("n6"); // 35 - 30 + 1
    expect(rows[28]!.label).toBe("marked");
    expect(rows[28]!.text).toContain("text 34");
  });
});

describe("rowsFromRpcPayload", () => {
  it("sorts by file index regardless of wire order", () => {
    const rows = rowsFromRpcPayload({
      nodes: [
        { id: "b", index: 2, category: "user", text: "second" },
        {
          id: "a",
          index: 1,
          category: "user",
          text: "first",
          userLabel: "start",
        },
      ],
    });
    expect(rows.map((r) => r.id)).toEqual(["a", "b"]);
    expect(rows[0]!.label).toBe("start");
  });
});

describe("resolveBranchRows", () => {
  it("prefers the local tree when both transports exist", async () => {
    const local = {
      order: ["x"],
      nodes: new Map([["x", { id: "x", event: msg("user", "local") }]]),
    };
    const session = faceify({
      getBranchTree: () => local,
      getLeafNodeId: () => "x",
      branchNodes: async () => ({
        nodes: [{ id: "r", index: 1, category: "user", text: "remote" }],
      }),
    });
    const listing = await resolveBranchRows(session);
    expect(listing!.rows[0]!.text).toContain("local");
    expect(listing!.leafId).toBe("x");
  });

  it("falls back to RPC carrying its leafId", async () => {
    const session = {
      branchNodes: async () => ({
        nodes: [{ id: "r", index: 1, category: "user", text: "remote" }],
        leafId: "r",
      }),
    };
    const listing = await resolveBranchRows(session);
    expect(listing!.rows[0]!.text).toBe("remote");
    expect(listing!.leafId).toBe("r");
  });

  it("returns null when neither transport exists", async () => {
    expect(await resolveBranchRows({})).toBeNull();
  });
});
