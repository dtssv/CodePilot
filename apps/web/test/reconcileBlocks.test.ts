// Block identity reconciliation: memoized renderers can only skip settled
// blocks when the grouping output preserves object identity across commits.
// These tests pin both directions — reuse when inputs are unchanged, fresh
// objects when anything observable changes.

import { describe, expect, it } from "vitest";
import { groupRows, reconcileBlocks } from "../src/state/selectors.js";
import type { Row } from "../src/state/rows.js";

function userMsg(id: string, text: string): Row {
  return {
    kind: "message",
    at: 0,
    msg: { id, role: "user", text, streaming: false },
  } as Row;
}

function assistantMsg(id: string, text: string, streaming: boolean): Row {
  return {
    kind: "message",
    at: 0,
    msg: { id, role: "assistant", text, streaming },
  } as Row;
}

function toolRow(id: string, status: string): Row {
  return {
    kind: "tool",
    at: 0,
    tool: { id, name: "bash", status, input: {}, target: "ls" },
  } as unknown as Row;
}

describe("reconcileBlocks", () => {
  it("output is content-identical to plain grouping", () => {
    const rows = [userMsg("u1", "hi"), assistantMsg("a1", "hello", false), toolRow("t1", "ok")];
    const plain = groupRows(rows);
    const reconciled = reconcileBlocks(undefined, groupRows(rows));
    expect(reconciled).toEqual(plain);
  });

  it("keeps identity for untouched blocks while the tail streams", () => {
    const base = [userMsg("u1", "question"), assistantMsg("a1", "answer one", false)];
    const step1rows = [...base, userMsg("u2", "next"), assistantMsg("a2", "part", true)];
    const step1 = reconcileBlocks(undefined, groupRows(step1rows));

    // Streaming continues: the tail assistant row object is replaced, the
    // settled prefix rows keep their identity — as the projection guarantees.
    const step2rows = [...step1rows.slice(0, 3), assistantMsg("a2", "partial answer", true)];
    const step2 = reconcileBlocks(step1, groupRows(step2rows));

    const firstTurn1 = step1.find((b) => b.kind === "assistant_turn");
    const firstTurn2 = step2.find((b) => b.kind === "assistant_turn");
    expect(firstTurn1).toBeDefined();
    expect(firstTurn2).toBe(firstTurn1);

    const userBubble1 = step1.find((b) => b.kind === "message");
    const userBubble2 = step2.find((b) => b.kind === "message");
    expect(userBubble2).toBe(userBubble1);

    // The live tail turn MUST change identity — its message object changed.
    const tail1 = step1[step1.length - 1];
    const tail2 = step2[step2.length - 1];
    expect(tail2).not.toBe(tail1);
    expect(step2).toEqual(groupRows(step2rows));
  });

  it("a tool status update inside a settled turn changes that turn's identity", () => {
    const rows1 = [userMsg("u1", "q"), toolRow("t1", "running"), assistantMsg("a1", "working", true)];
    const pass1 = reconcileBlocks(undefined, groupRows(rows1));
    const updatedTool = {
      kind: "tool",
      at: 0,
      tool: { id: "t1", name: "bash", status: "ok", input: {}, target: "ls" },
    } as unknown as Row;
    const rows2 = [rows1[0]!, updatedTool, rows1[2]!];
    const pass2 = reconcileBlocks(pass1, groupRows(rows2));
    // The user bubble is untouched and must be reused…
    expect(pass2[0]).toBe(pass1[0]);
    // …but the turn containing the updated tool must change identity.
    const turn1 = pass1.find((b) => b.kind === "assistant_turn");
    const turn2 = pass2.find((b) => b.kind === "assistant_turn");
    expect(turn2).not.toBe(turn1);
    expect(pass2).toEqual(groupRows(rows2));
  });

  it("reuses settled block objects when older history is prepended", () => {
    const older = [userMsg("u1", "older"), assistantMsg("a1", "old answer", false)];
    const tail = [userMsg("u2", "latest"), assistantMsg("a2", "answer", false)];
    const first = reconcileBlocks(undefined, groupRows(tail));
    const next = reconcileBlocks(first, groupRows([...older, ...tail]));
    expect(next.slice(2)).toEqual(first);
    expect(next[2]).toBe(first[0]);
    expect(next[3]).toBe(first[1]);
  });

  it("keeps keys stable for turns opened by non-message rows across prepends", () => {
    const tail = [
      userMsg("u2", "latest"),
      { kind: "system_notice", id: "n1", at: 5, noticeKind: "loop_detected", text: "loop" } as Row,
      assistantMsg("a2", "answer", false),
      userMsg("u3", "again"),
      { kind: "plan", at: 8, steps: [] } as Row,
      assistantMsg("a3", "final", false),
    ];
    const older = [userMsg("u1", "older"), assistantMsg("a1", "old answer", false)];
    const before = groupRows(tail).map((b) => b.key);
    const after = groupRows([...older, ...tail]).map((b) => b.key);
    expect(after.slice(2)).toEqual(before);
  });

  it("plan latest flag flipping in a settled turn prevents reuse", () => {
    const planRow = {
      kind: "plan",
      at: 0,
      steps: [{ text: "step", status: "pending" }],
    } as unknown as Row;
    const rows1 = [userMsg("u1", "q"), planRow, assistantMsg("a1", "x", true)];
    const pass1 = reconcileBlocks(undefined, groupRows(rows1));
    // A second plan arrives later: the first plan is no longer latest, and
    // the turn containing it must not be reused.
    const rows2 = [...rows1, assistantMsg("a1b", "more", true)];
    const planRow2 = {
      kind: "plan",
      at: 0,
      steps: [{ text: "s2", status: "pending" }],
    } as unknown as Row;
    const rows3 = [...rows2, planRow2, assistantMsg("a2", "y", true)];
    const pass2 = reconcileBlocks(pass1, groupRows(rows2));
    const pass3 = reconcileBlocks(pass2, groupRows(rows3));
    const firstTurn2 = pass2.find((b) => b.kind === "assistant_turn");
    const firstTurn3 = pass3.find((b) => b.kind === "assistant_turn");
    expect(firstTurn3).not.toBe(firstTurn2);
    expect(pass3).toEqual(groupRows(rows3));
  });
});
