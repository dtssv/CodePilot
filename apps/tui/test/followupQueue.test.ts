/**
 * Follow-up queue mirror: core `followup` events carry the full current queue
 * on every mutation, so the reducer replaces rather than merges. The queue
 * dock and the Up-to-take-back composer path both read `state.followUps`.
 */
import { describe, expect, it } from "vitest";
import { initialState, reducer, type TuiState } from "../src/ui/state.js";
import type { Event, FollowUpItem } from "@codepilot/core";

function makeState(): TuiState {
  return initialState({
    sessionId: "s1",
    cwd: "/tmp/proj",
    model: "m",
    permissionMode: "ask",
    agentMode: "agent",
  });
}

function item(id: string, text: string): FollowUpItem {
  return { id, text, queuedAt: Date.now() };
}

function followupEvent(action: "queued" | "removed" | "cleared" | "started" | "updated", items: FollowUpItem[]): Event {
  return { type: "followup", action, items } as Event;
}

describe("followup queue state", () => {
  it("starts empty", () => {
    expect(makeState().followUps).toEqual([]);
  });

  it("mirrors the full queue on queued/removed/updated events", () => {
    let state = makeState();
    state = reducer(state, {
      type: "event",
      event: followupEvent("queued", [item("a", "first")]),
    });
    expect(state.followUps.map((i) => i.text)).toEqual(["first"]);

    state = reducer(state, {
      type: "event",
      event: followupEvent("queued", [item("a", "first"), item("b", "second")]),
    });
    expect(state.followUps.map((i) => i.text)).toEqual(["first", "second"]);

    // Removed: the event carries the post-removal list, not the removed id.
    state = reducer(state, {
      type: "event",
      event: followupEvent("removed", [item("a", "first")]),
    });
    expect(state.followUps.map((i) => i.id)).toEqual(["a"]);

    // Updated: replacement text arrives inside the full list.
    state = reducer(state, {
      type: "event",
      event: followupEvent("updated", [item("a", "edited")]),
    });
    expect(state.followUps[0]?.text).toBe("edited");

    // Cleared/started drain the queue.
    state = reducer(state, {
      type: "event",
      event: followupEvent("cleared", []),
    });
    expect(state.followUps).toEqual([]);
  });
});
