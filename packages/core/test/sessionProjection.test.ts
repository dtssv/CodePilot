// io-free unit tests for the pure session projection: events in, data out —
// no sessions on disk, no providers, no clocks.

import { describe, expect, it } from "vitest";
import { foldSessionProjection } from "@codepilot/session-store/projection.js";
import type { Event } from "../src/types.js";

function user(id: string, text = "q"): Event {
  return {
    type: "message",
    id,
    role: "user",
    content: [{ type: "text", text }],
  };
}
function assistant(id: string, text = "a"): Event {
  return {
    type: "message",
    id,
    role: "assistant",
    content: [{ type: "text", text }],
  };
}
function statusRow(status: string, claim?: object): Event {
  return { type: "status", status, ...(claim ? { claim } : {}) } as Event;
}

describe("foldSessionProjection", () => {
  it("is pure: same input produces structurally equal output twice", () => {
    const events = [user("u1"), assistant("a1")];
    const first = foldSessionProjection(events);
    const second = foldSessionProjection(events);
    expect(first.run).toEqual(second.run);
    expect(first.turns).toEqual(second.turns);
    expect(first.tools.unansweredCallIds).toEqual(second.tools.unansweredCallIds);
    // No mutation of the input.
    expect(events).toHaveLength(2);
  });

  it("counts user turns and locates the last user index", () => {
    const events = [user("u1"), assistant("a1"), user("u2"), assistant("a2")];
    const p = foldSessionProjection(events);
    expect(p.turns.userTurns).toBe(2);
    expect(p.turns.lastUserIndex).toBe(2);
  });

  it("detects a stale mid-flight run (the crash signature)", () => {
    const running = foldSessionProjection([
      user("u1"),
      statusRow("running", {
        executionId: "x1",
        turn: 1,
        model: "m",
        startedAt: 1,
      }),
    ]);
    expect(running.run.interruptedMidFlight).toBe(true);
    expect(running.run.lastClaim?.executionId).toBe("x1");

    const idle = foldSessionProjection([user("u1"), statusRow("running"), statusRow("idle")]);
    expect(idle.run.interruptedMidFlight).toBe(false);

    const waiting = foldSessionProjection([user("u1"), statusRow("waiting_permission")]);
    expect(waiting.run.interruptedMidFlight).toBe(true);
  });

  it("pairs tool calls across both envelope shapes and reports orphans", () => {
    const events: Event[] = [
      user("u1"),
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tc1",
            name: "bash",
            input: { command: "ls" },
          },
        ],
      },
      {
        type: "tool_result",
        toolCallId: "tc1",
        name: "bash",
        content: "ok",
      } as Event,
      {
        type: "tool_call",
        id: "tc2",
        name: "bash",
        input: { command: "rm x" },
      } as Event,
    ];
    const p = foldSessionProjection(events);
    expect(p.tools.unansweredCallIds).toEqual(["tc2"]);
  });

  it("judges endsInError past transient tail rows", () => {
    const events: Event[] = [user("u1"), { type: "error", message: "boom" } as Event, statusRow("idle"), { type: "usage", usage: { input: 1 } } as Event];
    expect(foldSessionProjection(events).turns.endsInError).toBe(true);

    const clean: Event[] = [user("u1"), assistant("a1"), statusRow("idle")];
    expect(foldSessionProjection(clean).turns.endsInError).toBe(false);

    const afterInject: Event[] = [
      user("u1"),
      { type: "error", message: "boom" } as Event,
      {
        type: "context_injection",
        channel: "runtime",
        hash: "abc",
        text: "runtime",
      } as Event,
    ];
    expect(foldSessionProjection(afterInject).turns.endsInError).toBe(true);
  });

  it("tracks compaction boundaries with their degradation level", () => {
    const events: Event[] = [
      user("u1"),
      {
        type: "compaction",
        kind: "summary",
        summary: "s1",
        level: "summarize",
      } as unknown as Event,
      user("u2"),
      {
        type: "compaction",
        kind: "summary",
        summary: "s2",
        level: "hard-trim",
      } as unknown as Event,
    ];
    const p = foldSessionProjection(events);
    expect(p.compaction.count).toBe(2);
    expect(p.compaction.lastIndex).toBe(3);
    expect(p.compaction.lastLevel).toBe("hard-trim");
  });

  it("exposes the branch tree and selected leaf", () => {
    const events = [user("u1"), assistant("a1")];
    const p = foldSessionProjection(events);
    expect(p.branch.tree.order.length).toBeGreaterThan(0);
    // Linear legacy events chain into one path — leaf is the last node.
    expect(p.branch.leafNodeId).toBe(p.branch.tree.order[p.branch.tree.order.length - 1]);
  });

  it("handles the empty log without inventing state", () => {
    const p = foldSessionProjection([]);
    expect(p.run.lastStatus).toBeNull();
    expect(p.run.interruptedMidFlight).toBe(false);
    expect(p.turns.userTurns).toBe(0);
    expect(p.turns.lastUserIndex).toBe(-1);
    expect(p.tools.unansweredCallIds).toEqual([]);
    expect(p.compaction.count).toBe(0);
  });
});
