// RunTranscriptState transition discipline: arrays are replaced, never
// destructively mutated, so references captured before a transition keep
// their content; the produced increment grows only by append while live.

import { describe, expect, it } from "vitest";
import { RunTranscriptState } from "@codepilot/agentloop/agent-run/transcriptState.js";
import type { Event } from "../src/types.js";

const ev = (id: string): Event => ({
  type: "message",
  id,
  role: "assistant",
  content: [{ type: "text", text: `text-${id}` }],
});

describe("RunTranscriptState", () => {
  it("init detaches from the host transcript array", () => {
    const hostLog: Event[] = [ev("h1")];
    const state = RunTranscriptState.init(hostLog);
    hostLog.push(ev("h2"));
    expect(state.history.map((e) => e.id)).toEqual(["h1"]);
  });

  it("append grows the live produced increment", () => {
    const state = RunTranscriptState.init([]);
    state.append(ev("p1"));
    state.append(ev("p2"));
    expect(state.produced.map((e) => e.id)).toEqual(["p1", "p2"]);
  });

  it("compaction: pre-compaction references keep their exact content", () => {
    const state = RunTranscriptState.init([ev("h1"), ev("h2")]);
    state.append(ev("p1"));
    state.append(ev("p2"));

    const historyBefore = state.history;
    const producedBefore = state.produced;
    const evictedBefore = state.evicted;

    state.applyCompaction([ev("summary")]);

    // The captured pre-compaction values are frozen: same arrays, same content.
    expect(historyBefore.map((e) => e.id)).toEqual(["h1", "h2"]);
    expect(producedBefore.map((e) => e.id)).toEqual(["p1", "p2"]);
    expect(evictedBefore.length).toBe(0);

    // The transition result: compacted prefix, empty increment, full eviction record.
    expect(state.history.map((e) => e.id)).toEqual(["summary"]);
    expect(state.produced.length).toBe(0);
    expect(state.evicted.map((e) => e.id)).toEqual(["p1", "p2"]);
  });

  it("a second compaction accumulates the eviction record without touching the first", () => {
    const state = RunTranscriptState.init([ev("h1")]);
    state.append(ev("p1"));
    state.applyCompaction([ev("s1")]);
    const evictedAfterFirst = state.evicted;

    state.append(ev("p2"));
    state.applyCompaction([ev("s2")]);

    expect(evictedAfterFirst.map((e) => e.id)).toEqual(["p1"]);
    expect(state.evicted.map((e) => e.id)).toEqual(["p1", "p2"]);
    expect(state.history.map((e) => e.id)).toEqual(["s2"]);
  });

  it("dropProduced never splices: the pre-drop array is untouched", () => {
    const state = RunTranscriptState.init([]);
    state.append(ev("p1"));
    state.append({
      type: "message_delta",
      messageId: "m1",
      text: "x",
    } as unknown as Event);
    state.append(ev("p2"));

    const before = state.produced;
    state.dropProduced((e) => e.type === "message_delta");

    expect(before.length).toBe(3);
    expect(state.produced.map((e) => e.id ?? e.type)).toEqual(["p1", "p2"]);
  });

  it("replaceHistory keeps the produced increment (overflow-shrink path)", () => {
    const state = RunTranscriptState.init([ev("h1")]);
    state.append(ev("p1"));
    state.replaceHistory([ev("compacted")]);
    expect(state.history.map((e) => e.id)).toEqual(["compacted"]);
    expect(state.produced.map((e) => e.id)).toEqual(["p1"]);
    expect(state.evicted.length).toBe(0);
  });

  it("snapshot shares structure: same array identities, no copies", () => {
    const state = RunTranscriptState.init([ev("h1")]);
    state.append(ev("p1"));
    const snap = state.snapshot();
    expect(snap.history).toBe(state.history);
    expect(snap.produced).toBe(state.produced);
    expect(snap.evicted).toBe(state.evicted);
  });
});
