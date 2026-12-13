import { describe, expect, it } from "vitest";
import {
  projectContextEdits
} from "@codepilot/context/contextTransform.js";
import { compactTranscriptToProviderMessages } from "@codepilot/agentloop/agent-messages.js";
import type { Event } from "../src/types.js";

function msg(id: string, role: "user" | "assistant", text: string): Event {
  return { type: "message", id, role, content: [{ type: "text", text }] } as Event;
}
function toolResult(callId: string, content: string): Event {
  return { type: "tool_result", toolCallId: callId, content } as Event;
}
function edit(target: string, replacement: string | null): Event {
  return { type: "context_edit", target, replacement } as Event;
}

describe("projectContextEdits", () => {
  it("returns the input unchanged when no edits exist", () => {
    const events = [msg("m1", "user", "hello")];
    expect(projectContextEdits(events)).toBe(events);
  });

  it("rewrites a targeted message into a single text block", () => {
    const events = [msg("m1", "user", "secret typo"), edit("m1", "corrected")];
    const projected = projectContextEdits(events);
    const m = projected.find((e) => e.type === "message" && e.id === "m1");
    expect(m && m.type === "message" && m.content).toEqual([
      { type: "text", text: "corrected" },
    ]);
  });

  it("hides a message when the replacement is null", () => {
    const events = [msg("m1", "user", "oops"), msg("m2", "user", "keep"), edit("m1", null)];
    const projected = projectContextEdits(events);
    expect(projected.filter((e) => e.type === "message").map((e) => e.type === "message" && e.id)).toEqual(["m2"]);
  });

  it("redacts a tool result but keeps the structural pairing", () => {
    const events = [toolResult("tc1", "sensitive output"), edit("tc1", null)];
    const projected = projectContextEdits(events);
    const r = projected.find((e) => e.type === "tool_result");
    expect(r).toBeDefined();
    expect(r && r.type === "tool_result" && r.content).toContain("redacted");
  });

  it("substitutes tool result content with a string replacement", () => {
    const events = [toolResult("tc1", "raw"), edit("tc1", "summary")];
    const r = projectContextEdits(events).find((e) => e.type === "tool_result");
    expect(r && r.type === "tool_result" && r.content).toBe("summary");
  });

  it("last edit per target wins", () => {
    const events = [msg("m1", "user", "a"), edit("m1", "first"), edit("m1", "second")];
    const m = projectContextEdits(events).find((e) => e.type === "message");
    expect(m && m.type === "message" && m.content[0]).toEqual({ type: "text", text: "second" });
  });

  it("does not mutate the input events", () => {
    const original = msg("m1", "user", "original");
    const events = [original, edit("m1", "changed")];
    projectContextEdits(events);
    expect(original.type === "message" && original.content[0]).toEqual({
      type: "text",
      text: "original",
    });
  });

  it("edit events never render into provider messages", () => {
    const events = [msg("m1", "user", "hi"), edit("m1", "hi again")];
    const out = compactTranscriptToProviderMessages(events, "");
    const text = JSON.stringify(out);
    expect(text).not.toContain("context_edit");
    expect(text).toContain("hi again");
    expect(text).not.toContain('"hi"');
  });

  it("provider rendering reflects edits end-to-end", () => {
    const events = [
      msg("m1", "user", "deploy to prod"),
      edit("m1", null),
      msg("m2", "user", "never mind, just lint"),
    ];
    const out = compactTranscriptToProviderMessages(events, "");
    const text = JSON.stringify(out);
    expect(text).not.toContain("deploy to prod");
    expect(text).toContain("never mind");
  });
});
