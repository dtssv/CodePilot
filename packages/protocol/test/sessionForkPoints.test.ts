// session/fork-points: user-message summaries with event indexes over the
// wire — never full event payloads.

import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "@codepilot/core";
import { handleSessionForkPoints } from "../src/server/handlers/session.js";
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
function assistantMsg(text: string): Event {
  return {
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    ts: 1,
  } as Event;
}

describe("session/history/forkPoints RPC", () => {
  const ctx = {
    initialized: true,
    sessions: new Map(),
  } as unknown as ServerContext;

  afterEach(() => {
    liveSessions.delete("stub-live");
  });

  function stub(events: Event[]) {
    return { id: "stub", history: { getEvents: () => events } } as never;
  }

  it("returns user messages with their event indexes, skipping other roles", () => {
    const events = [userMsg("first question"), assistantMsg("answer"), userMsg("second question")];
    liveSessions.set("stub-live", {
      session: stub(events),
      holders: new Set(),
      prompts: new Map(),
    } as never);
    const res = handleSessionForkPoints(ctx, { sessionId: "stub-live" });
    expect(res.points).toEqual([
      { index: 0, text: "first question" },
      { index: 2, text: "second question" },
    ]);
    // Wire shape is plain JSON.
    expect(() => JSON.stringify(res)).not.toThrow();
  });

  it("truncates long previews and skips empty user messages", () => {
    const events = [userMsg("x".repeat(200)), userMsg("   ")];
    liveSessions.set("stub-live", {
      session: stub(events),
      holders: new Set(),
      prompts: new Map(),
    } as never);
    const res = handleSessionForkPoints(ctx, { sessionId: "stub-live" });
    expect(res.points).toHaveLength(1);
    expect(res.points[0]!.text).toHaveLength(120);
  });

  it("unknown sessions are rejected", () => {
    expect(() => handleSessionForkPoints(ctx, { sessionId: "nope" })).toThrow(/session not found/);
  });
});

describe("fork point identity", () => {
  const ctx = {
    initialized: true,
    sessions: new Map(),
  } as unknown as ServerContext;

  afterEach(() => {
    liveSessions.delete("stub-live");
  });

  it("carries the message event id so clients can match a rendered row exactly", () => {
    const withId = {
      type: "message",
      role: "user",
      id: "msg-42",
      content: [{ type: "text", text: "hello" }],
      ts: 1,
    } as Event;
    liveSessions.set("stub-live", {
      session: { id: "stub", history: { getEvents: () => [withId] } },
      holders: new Set(),
      prompts: new Map(),
    } as never);
    const res = handleSessionForkPoints(ctx, { sessionId: "stub-live" });
    expect(res.points[0]).toMatchObject({
      index: 0,
      id: "msg-42",
      text: "hello",
    });
  });
});
