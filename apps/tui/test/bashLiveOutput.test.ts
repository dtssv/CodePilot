// bash_output transient events drive the live-output preview on running bash
// rows; the authoritative tool_result supersedes and clears the preview.

import { describe, expect, it } from "vitest";
import { initialState, reducer, type TuiState } from "../src/ui/state.js";
import type { Event } from "@codepilot/core";

function base(): TuiState {
  return initialState({
    sessionId: "s1",
    cwd: "/tmp/proj",
    model: "mock",
    permissionMode: "ask",
    agentMode: "agent",
  });
}

function emit(state: TuiState, event: Event): TuiState {
  return reducer(state, { type: "event", event });
}

function toolCall(id: string): Event {
  // The wire shape: the call identifier is the `id` field itself — the same
  // provider tool-call id the engine later echoes as bash_output.toolCallId.
  return {
    type: "tool_call",
    id,
    name: "bash",
    input: { command: "make build" },
    ts: Date.now(),
    sessionId: "s1",
  } as Event;
}

function preview(id: string, tail: string, truncated = false): Event {
  return {
    type: "bash_output",
    toolCallId: id,
    tail,
    truncated,
    id: `pv-${id}`,
    ts: Date.now(),
    sessionId: "s1",
  } as Event;
}

function toolResult(id: string, content: string): Event {
  return {
    type: "tool_result",
    toolCallId: id,
    name: "bash",
    content,
    isError: false,
    id: `res-${id}`,
    ts: Date.now(),
    sessionId: "s1",
  } as Event;
}

function rowFor(s: TuiState, id: string) {
  const row = s.rows.find((r) => r.kind === "tool" && r.tool.id === id);
  return row?.kind === "tool" ? row.tool : undefined;
}

describe("bash_output live preview", () => {
  it("attaches the tail to the running row and replaces it wholesale", () => {
    let s = emit(base(), toolCall("c1"));
    s = emit(s, preview("c1", "compiling a.c"));
    expect(rowFor(s, "c1")?.liveOutput?.tail).toBe("compiling a.c");

    // Second emission replaces, not appends.
    s = emit(s, preview("c1", "compiling a.c\nlinking"));
    expect(rowFor(s, "c1")?.liveOutput?.tail).toBe("compiling a.c\nlinking");
  });

  it("tracks the truncated flag for oversized output", () => {
    let s = emit(base(), toolCall("c1"));
    s = emit(s, preview("c1", "end-of-stream", true));
    expect(rowFor(s, "c1")?.liveOutput?.truncated).toBe(true);
  });

  it("clears the preview when the authoritative tool_result lands", () => {
    let s = emit(base(), toolCall("c1"));
    s = emit(s, preview("c1", "working…"));
    s = emit(s, toolResult("c1", "compiling a.c\nlinking\ndone"));
    expect(rowFor(s, "c1")?.liveOutput).toBeUndefined();
    expect(rowFor(s, "c1")?.resultText).toMatch(/done/);
  });

  it("ignores late previews for rows that already finished", () => {
    let s = emit(base(), toolCall("c1"));
    s = emit(s, toolResult("c1", "done"));
    s = emit(s, preview("c1", "late-arriving-output"));
    expect(rowFor(s, "c1")?.liveOutput).toBeUndefined();
  });

  it("folds relayed previews into the sub-agent step they came from", () => {
    // A team member's bash_output reaches the parent wrapped in a `subagent`
    // event; it must land on the nested step, not leak to top-level rows.
    let s = emit(base(), toolCall("c1"));
    s = emit(s, {
      type: "subagent",
      parentToolCallId: "c1",
      index: 0,
      objective: "build it",
      id: "sa-1",
      ts: Date.now(),
      sessionId: "s1",
    } as Event);
    s = emit(s, {
      type: "subagent",
      parentToolCallId: "c1",
      index: 0,
      objective: "build it",
      id: "sa-2",
      ts: Date.now(),
      sessionId: "s1",
      event: {
        type: "tool_call",
        id: "inner-1",
        name: "bash",
        input: { command: "make" },
      },
    } as Event);
    s = emit(s, {
      type: "subagent",
      parentToolCallId: "c1",
      index: 0,
      objective: "build it",
      id: "sa-3",
      ts: Date.now(),
      sessionId: "s1",
      event: {
        type: "bash_output",
        toolCallId: "inner-1",
        tail: "compiling…",
        truncated: false,
      },
    } as Event);
    const parent = rowFor(s, "c1");
    const step = parent?.subagents?.[0]?.steps.find((st) => st.id === "inner-1");
    expect(step?.liveOutput?.tail).toBe("compiling…");
    expect(parent?.liveOutput).toBeUndefined();
  });

  it("does not cross-attribute parallel calls — correlation is by toolCallId", () => {
    let s = emit(base(), toolCall("c1"));
    s = emit(s, toolCall("c2"));
    s = emit(s, preview("c2", "output-of-second"));
    expect(rowFor(s, "c1")?.liveOutput).toBeUndefined();
    expect(rowFor(s, "c2")?.liveOutput?.tail).toBe("output-of-second");
  });
});
