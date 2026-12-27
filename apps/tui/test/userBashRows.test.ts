// user_bash streaming rows: ephemeral chunks upsert a live row keyed by
// execution id; the durable event replaces it in place — never duplicates.

import { describe, expect, it } from "vitest";
import { initialState, reducer, type Row } from "../src/ui/state.js";
import type { Event } from "@codepilot/core";

function bashRows(rows: Row[]): Extract<Row, { kind: "user-bash" }>[] {
  return rows.filter((r) => r.kind === "user-bash") as Extract<Row, { kind: "user-bash" }>[];
}

function freshState() {
  return initialState({
    sessionId: "test",
    cwd: "/tmp",
    model: undefined,
    permissionMode: "ask",
    agentMode: "agent",
  });
}

function chunk(id: string, delta: string): Event {
  return {
    type: "user_bash_output",
    id,
    command: "make build",
    delta,
  } as Event;
}

function durable(id: string, output: string): Event {
  return {
    type: "user_bash",
    id,
    command: "make build",
    output,
    exitCode: 0,
    cancelled: false,
    truncated: false,
    ts: 1,
  } as Event;
}

describe("user_bash streaming rows", () => {
  it("chunks accumulate into a single running row", () => {
    let s = freshState();
    s = reducer(s, { type: "event", event: chunk("ub_1", "first\n") });
    s = reducer(s, { type: "event", event: chunk("ub_1", "second\n") });
    const rows = bashRows(s.rows);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.running).toBe(true);
    expect(rows[0]!.output).toBe("first\nsecond\n");
  });

  it("separate executions keep separate rows", () => {
    let s = freshState();
    s = reducer(s, { type: "event", event: chunk("ub_1", "a") });
    s = reducer(s, { type: "event", event: chunk("ub_2", "b") });
    expect(bashRows(s.rows)).toHaveLength(2);
  });

  it("the durable event replaces the live row in place", () => {
    let s = freshState();
    s = reducer(s, { type: "event", event: chunk("ub_1", "partial") });
    const posBefore = s.rows.findIndex((r) => r.kind === "user-bash");
    s = reducer(s, {
      type: "event",
      event: durable("ub_1", "partial-complete"),
    });
    const rows = bashRows(s.rows);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.running).toBe(false);
    expect(rows[0]!.output).toBe("partial-complete");
    expect(s.rows.findIndex((r) => r.kind === "user-bash")).toBe(posBefore);
  });

  it("a deferred durable event still replaces the streamed row", () => {
    // Busy-path: chunks stream live, the turn ends much later, the durable
    // event arrives at flush time — the row must not duplicate.
    let s = freshState();
    s = reducer(s, { type: "event", event: chunk("ub_1", "x".repeat(100)) });
    s = reducer(s, { type: "event", event: chunk("ub_1", "y") });
    s = reducer(s, { type: "event", event: durable("ub_1", "final output") });
    expect(bashRows(s.rows)).toHaveLength(1);
    expect(bashRows(s.rows)[0]!.output).toBe("final output");
  });

  it("a durable event without any stream appends normally", () => {
    let s = freshState();
    s = reducer(s, { type: "event", event: durable("ub_9", "done") });
    expect(bashRows(s.rows)).toHaveLength(1);
    expect(bashRows(s.rows)[0]!.running).toBe(false);
  });
});
