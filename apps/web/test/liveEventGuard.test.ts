// Flush-time session guard: events accepted while a session was live must not
// paint onto a different session when the batch lands after the user left.

import type { Event } from "@codepilot/core";
import { describe, expect, it } from "vitest";
import { eventsForLiveSession, type TaggedEvent } from "../src/state/liveEventGuard.js";

const ev = (id: string): Event =>
  ({
    type: "message_delta",
    messageId: id,
    delta: { type: "text", text: "x" },
  }) as Event;
const tag = (sessionId: string, id: string): TaggedEvent => ({
  sessionId,
  event: ev(id),
});

describe("eventsForLiveSession", () => {
  it("keeps only events of the live session, in arrival order", () => {
    const batch = [tag("s1", "a"), tag("s2", "b"), tag("s1", "c")];
    const out = eventsForLiveSession(batch, "s1");
    expect(out).toHaveLength(2);
    expect((out[0] as { messageId: string }).messageId).toBe("a");
    expect((out[1] as { messageId: string }).messageId).toBe("c");
  });

  it("drops the whole batch when the user left the session", () => {
    const batch = [tag("s1", "a"), tag("s1", "b")];
    expect(eventsForLiveSession(batch, "s2")).toHaveLength(0);
  });

  it("rejects everything when no session is open", () => {
    expect(eventsForLiveSession([tag("s1", "a")], "")).toHaveLength(0);
  });

  it("passes a homogeneous batch through complete", () => {
    const batch = [tag("s1", "a"), tag("s1", "b")];
    expect(eventsForLiveSession(batch, "s1")).toHaveLength(2);
  });
});
