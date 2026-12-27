// session/branch-nodes + session/branch-from: wire shape and leaf-move
// pass-through for the in-session branch navigator.

import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "@codepilot/core";
import { handleSessionBranchFrom, handleSessionBranchNodes } from "../src/server/handlers/session.js";
import { liveSessions } from "../src/server/liveSessions.js";
import type { ServerContext } from "../src/server/context.js";

function userMsg(text: string): Event {
  return {
    type: "message",
    role: "user",
    content: [{ type: "text", text }],
    ts: 1,
  } as Event;
}

function stubSession() {
  const nodes = new Map([
    [
      "n1",
      {
        id: "n1",
        parentId: undefined,
        index: 0,
        event: userMsg("first question"),
      },
    ],
    ["n2", { id: "n2", parentId: "n1", index: 1, event: userMsg("second question") }],
  ]);
  const calls: string[] = [];
  return {
    session: {
      id: "stub",
      history: {
        getBranchTree: () => ({
          nodes,
          order: ["n1", "n2"],
          roots: ["n1"],
          lastId: "n2",
        }),
        getLeafNodeId: () => "n2",
        branchFrom: async (nodeId: string) => {
          calls.push(nodeId);
        },
      },
    } as never,
    calls,
  };
}

describe("session branch navigation RPC", () => {
  const ctx = {
    initialized: true,
    sessions: new Map(),
  } as unknown as ServerContext;

  afterEach(() => {
    liveSessions.delete("stub-live");
  });

  it("branch-nodes returns summaries and the leaf id", async () => {
    const { session } = stubSession();
    liveSessions.set("stub-live", {
      session,
      holders: new Set(),
      prompts: new Map(),
    } as never);
    const res = await handleSessionBranchNodes(ctx, { sessionId: "stub-live" });
    expect(res.leafId).toBe("n2");
    expect(res.nodes).toHaveLength(2);
    const first = res.nodes[0] as {
      id: string;
      category: string;
      text: string;
    };
    expect(first.id).toBe("n1");
    expect(first.category).toBe("user");
    expect(first.text).toContain("first question");
    // The wire shape is plain JSON — no Maps, no class instances.
    expect(() => JSON.stringify(res)).not.toThrow();
  });

  it("branch-from forwards the node id to the live session", async () => {
    const { session, calls } = stubSession();
    liveSessions.set("stub-live", {
      session,
      holders: new Set(),
      prompts: new Map(),
    } as never);
    const res = await handleSessionBranchFrom(ctx, {
      sessionId: "stub-live",
      nodeId: "n1",
    });
    expect(res).toEqual({ ok: true });
    expect(calls).toEqual(["n1"]);
  });

  it("unknown sessions are rejected", async () => {
    await expect(handleSessionBranchNodes(ctx, { sessionId: "nope" })).rejects.toThrow(/session not found/);
  });
});
