// bash_output transient events drive the live-output preview on running bash
// rows in the web client — same semantics as the TUI reducer.

import { describe, expect, it } from "vitest";

import type { Event } from "@codepilot/core";
import { initialState, reducer, type AppState } from "../src/state/reducer.js";
import type { Row } from "../src/state/rows.js";

function drive(events: Event[], from = initialState("/repo")): AppState {
  return events.reduce((acc, event) => reducer(acc, { type: "event", event }), from);
}

function toolCall(id: string): Event {
  return {
    type: "tool_call",
    id,
    name: "bash",
    input: { command: "make" },
  } as Event;
}

function preview(id: string, tail: string, truncated = false): Event {
  return { type: "bash_output", toolCallId: id, tail, truncated } as Event;
}

function toolResult(id: string, content: string): Event {
  return {
    type: "tool_result",
    toolCallId: id,
    name: "bash",
    content,
    isError: false,
  } as Event;
}

function toolRow(state: AppState, id: string) {
  const row = state.rows.find((r): r is Extract<Row, { kind: "tool" }> => r.kind === "tool" && r.tool.id === id);
  return row?.tool;
}

describe("bash_output live preview (web)", () => {
  it("attaches the tail to the running row and replaces it wholesale", () => {
    let s = drive([toolCall("c1"), preview("c1", "compiling")]);
    expect(toolRow(s, "c1")?.liveOutput?.tail).toBe("compiling");
    s = drive([toolCall("c1"), preview("c1", "a"), preview("c1", "a\nb")]);
    expect(toolRow(s, "c1")?.liveOutput?.tail).toBe("a\nb");
    expect(toolRow(s, "c1")?.liveOutput?.truncated).toBe(false);
  });

  it("clears the preview when the authoritative tool_result lands", () => {
    const s = drive([toolCall("c1"), preview("c1", "working"), toolResult("c1", "done")]);
    expect(toolRow(s, "c1")?.liveOutput).toBeUndefined();
    expect(toolRow(s, "c1")?.result).toBe("done");
  });

  it("ignores late previews for finished rows and unknown calls", () => {
    const s = drive([toolCall("c1"), toolResult("c1", "done"), preview("c1", "late")]);
    expect(toolRow(s, "c1")?.liveOutput).toBeUndefined();
    // Unknown call id: no phantom row created.
    const s2 = drive([preview("ghost", "x")]);
    expect(s2.rows.filter((r) => r.kind === "tool")).toHaveLength(0);
  });
});
