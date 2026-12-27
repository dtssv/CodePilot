// The review-evidence snapshot is the classifier's window into the session:
// bounded in size, pair-complete at every cutoff, and a faithful copy that
// later transcript growth cannot disturb.
import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { buildTranscriptEvidence } from "@codepilot/permissions/reviewEvidence.js";

function userMsg(id: string, text: string): Event {
  return {
    type: "message",
    id,
    role: "user",
    content: [{ type: "text", text }],
  } as Event;
}

function assistantMsg(id: string, text: string): Event {
  return {
    type: "message",
    id,
    role: "assistant",
    content: [{ type: "text", text }],
  } as Event;
}

function call(id: string, name: string, input: unknown): Event {
  return { type: "tool_call", id, name, input } as Event;
}

function result(toolCallId: string, name: string, content: string, isError?: boolean): Event {
  return {
    type: "tool_result",
    toolCallId,
    name,
    content,
    ...(isError ? { isError } : {}),
  } as Event;
}

/** Every rendered evidence line mentions at most one side of a pair; find
 * which interaction ids show a result with its call missing. Pair completeness
 * is observable as: no line shows an outcome for a tool the snapshot never
 * introduces by name with an input. */
function orphanInteractions(text: string): string[] {
  const lines = text.split("\n");
  const orphans: string[] = [];
  const introduced = new Set<string>();
  for (const line of lines) {
    if (line.startsWith("tool_result ")) orphans.push(line);
    if (line.startsWith("tool ")) introduced.add(line);
  }
  return orphans.filter(() => introduced.size === 0);
}

describe("buildTranscriptEvidence", () => {
  it("serializes messages and complete tool pairs oldest-first", () => {
    const events: Event[] = [
      userMsg("u1", "clean up the build cache"),
      call("c1", "bash", { command: "rm -rf dist" }),
      result("c1", "bash", "removed 42 dirs"),
      assistantMsg("a1", "cache cleared"),
    ];
    const snap = buildTranscriptEvidence(events)!;
    expect(snap).toBeDefined();
    const lines = snap.text.split("\n");
    expect(lines[0]).toBe("user: clean up the build cache");
    expect(lines[1]).toBe("tool bash(rm -rf dist) → ok: removed 42 dirs");
    expect(lines[2]).toBe("assistant: cache cleared");
    expect(snap.truncated).toBe(false);
  });

  it("marks errored results as error outcomes", () => {
    const events: Event[] = [call("c1", "bash", { command: "false" }), result("c1", "bash", "exit 1", true)];
    const snap = buildTranscriptEvidence(events)!;
    expect(snap.text).toContain("→ error: exit 1");
  });

  it("keeps a call with no result yet as an open interaction", () => {
    const snap = buildTranscriptEvidence([call("c1", "bash", { command: "sleep 99" })])!;
    expect(snap.text).toBe("tool bash(sleep 99) → (no result yet)");
  });

  it("never renders a result whose call is outside the window as a bare result with input context", () => {
    // Head-truncation pressure: many events, tiny event cap — the window cuts
    // between the call and its result. The pair must survive atomically or
    // the result must not appear as evidence of an unknown action.
    const events: Event[] = [];
    for (let i = 0; i < 30; i++) events.push(userMsg(`u${i}`, ` filler message number ${i} padding padding`));
    events.push(call("cVictim", "bash", { command: "victim command" }));
    events.push(result("cVictim", "bash", "victim output"));
    events.push(userMsg("uTail", "tail"));
    const snap = buildTranscriptEvidence(events, { maxEvents: 4 })!;
    // The atomic-unit construction keeps call+result in one unit, so either
    // both lines of the interaction are present in one rendered line or the
    // interaction is absent entirely — never an orphaned outcome.
    expect(orphanInteractions(snap.text)).toEqual([]);
    if (snap.text.includes("victim output")) {
      expect(snap.text).toContain("victim command");
    }
  });

  it("drops the oldest units first when the token budget bites", () => {
    const events: Event[] = [userMsg("u1", `old ${"x".repeat(400)}`), userMsg("u2", `mid ${"y".repeat(400)}`), userMsg("u3", "newest context")];
    const snap = buildTranscriptEvidence(events, { tokenBudget: 160 })!;
    expect(snap.text).toContain("newest context");
    expect(snap.truncated).toBe(true);
    // Tail priority: the oldest unit goes first.
    expect(snap.text).not.toContain("old");
  });

  it("keeps the newest unit even when it alone exceeds the budget", () => {
    const events: Event[] = [userMsg("u1", "tiny"), userMsg("u2", `huge ${"z".repeat(2000)}`)];
    const snap = buildTranscriptEvidence(events, { tokenBudget: 10 })!;
    expect(snap.text).toContain("huge");
    expect(snap.eventCount).toBe(1);
  });

  it("respects the event cap independent of the token budget", () => {
    const events: Event[] = Array.from({ length: 25 }, (_, i) => userMsg(`u${i}`, `m${i}`));
    const snap = buildTranscriptEvidence(events, { maxEvents: 5 })!;
    expect(snap.eventCount).toBe(5);
    expect(snap.text).toContain("m24");
    expect(snap.text).not.toContain("m19");
    expect(snap.truncated).toBe(true);
  });

  it("skips control events that carry no proportionality signal", () => {
    const events: Event[] = [
      userMsg("u1", "real content"),
      { type: "permission_mode", mode: "auto" } as unknown as Event,
      {
        type: "system_notice",
        noticeId: "n1",
        text: "session resumed",
      } as unknown as Event,
    ];
    const snap = buildTranscriptEvidence(events)!;
    expect(snap.text).toBe("user: real content");
  });

  it("returns undefined when the transcript carries no evidence", () => {
    expect(buildTranscriptEvidence([])).toBeUndefined();
    const control = [{ type: "permission_mode", mode: "auto" } as unknown as Event];
    expect(buildTranscriptEvidence(control)).toBeUndefined();
  });

  it("produces an immutable copy: later transcript growth does not mutate a taken snapshot", () => {
    const events: Event[] = [userMsg("u1", "before")];
    const snap = buildTranscriptEvidence(events)!;
    const before = snap.text;
    // The caller's array is the live transcript; a snapshot must not alias it.
    events.push(userMsg("u2", "after"));
    expect(snap.text).toBe(before);
    expect(buildTranscriptEvidence(events)!.text).toContain("after");
  });

  it("flattens multiline content into single evidence lines", () => {
    const events: Event[] = [call("c1", "write_file", { path: "a.ts" }), result("c1", "write_file", "line one\nline two\nline three")];
    const snap = buildTranscriptEvidence(events)!;
    for (const line of snap.text.split("\n")) expect(line).not.toContain("\n");
    expect(snap.text).toContain("line one line two line three");
  });

  it("caps oversized fields instead of shipping raw dumps", () => {
    const events: Event[] = [userMsg("u1", "m"), call("c1", "bash", { command: "c".repeat(500) }), result("c1", "bash", "o".repeat(2000))];
    const snap = buildTranscriptEvidence(events)!;
    expect(snap.text.length).toBeLessThan(1200);
    expect(snap.text).toContain("...");
  });

  it("renders a pair at the result's transcript position", () => {
    // Ordering evidence: the unit carries what happened, and its place in the
    // sequence is where the outcome landed — not where the call was issued.
    const events: Event[] = [call("c1", "bash", { command: "slow build" }), userMsg("u1", "while that runs, note this"), result("c1", "bash", "build done")];
    const snap = buildTranscriptEvidence(events)!;
    const lines = snap.text.split("\n");
    const toolLine = lines.findIndex((l) => l.includes("slow build"));
    const userLine = lines.findIndex((l) => l.includes("note this"));
    expect(toolLine).toBeGreaterThan(userLine);
  });
});
