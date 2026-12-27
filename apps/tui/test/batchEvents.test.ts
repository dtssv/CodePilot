// Batched event folding must be observationally identical to folding the same
// events one commit at a time — the batch is a transport compression, not a
// semantic change.

import type { Event } from "@codepilot/core";
import { describe, expect, it } from "vitest";
import { initialState, reducer, type TuiState } from "../src/ui/state.js";

function start(): TuiState {
  return initialState({
    sessionId: "s1",
    cwd: "/tmp/proj",
    model: "mock",
    permissionMode: "ask",
    agentMode: "agent",
  });
}

function streamScript(): Event[] {
  return [
    {
      type: "message_delta",
      messageId: "m1",
      delta: { type: "text", text: "Hel" },
    },
    {
      type: "message_delta",
      messageId: "m1",
      delta: { type: "text", text: "lo" },
    },
    {
      type: "message_delta",
      messageId: "m1",
      delta: { type: "text", text: " world" },
    },
    {
      type: "message",
      id: "m1",
      role: "assistant",
      content: [{ type: "text", text: "Hello world" }],
      model: "claude-sonnet-4-5",
    },
    {
      type: "tool_call",
      id: "t1",
      name: "read_file",
      input: { path: "a.ts" },
    } as Event,
    {
      type: "tool_result",
      toolCallId: "t1",
      name: "read_file",
      content: "file body",
    } as Event,
    {
      type: "message_delta",
      messageId: "m2",
      delta: { type: "text", text: "done" },
    },
    {
      type: "message",
      id: "m2",
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      model: "claude-sonnet-4-5",
    },
  ];
}

// Fold timestamps differ between runs; they are wall-clock metadata, not
// folded content.
function stripTimes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripTimes);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = k === "at" || k.endsWith("At") ? 0 : stripTimes(v);
    }
    return out;
  }
  return value;
}

describe("batched event folding", () => {
  it("batch-folded state equals per-event folded state for a mixed stream", () => {
    const events = streamScript();
    const perEvent = events.reduce((acc, event) => reducer(acc, { type: "event", event }), start());
    const batched = reducer(start(), { type: "events", events });
    expect(stripTimes(batched)).toEqual(stripTimes(perEvent));
    // Non-vacuousness: the script must actually fold into content rows.
    expect(perEvent.rows.length).toBeGreaterThanOrEqual(3);
    expect(perEvent.rows.some((r) => r.kind === "tool")).toBe(true);
  });

  it("empty batch is a no-op state-wise", () => {
    const s = start();
    const next = reducer(s, { type: "events", events: [] });
    expect(next.rows).toBe(s.rows);
  });

  it("interleaved batches and single events commute", () => {
    const events = streamScript();
    const half = Math.floor(events.length / 2);
    const mixed = reducer(
      events.slice(0, half).reduce((acc, event) => reducer(acc, { type: "event", event }), start()),
      { type: "events", events: events.slice(half) },
    );
    const perEvent = events.reduce((acc, event) => reducer(acc, { type: "event", event }), start());
    expect(stripTimes(mixed)).toEqual(stripTimes(perEvent));
  });
});
