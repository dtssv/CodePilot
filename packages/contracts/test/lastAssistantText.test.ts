import { describe, expect, it } from "vitest";
import { lastAssistantText } from "@codepilot/contracts/lastAssistantText.js";
import type { Event } from "@codepilot/contracts/events.js";

function assistant(text: string): Event {
  return {
    type: "message",
    id: "a",
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    ts: 0,
  } as Event;
}
function user(text: string): Event {
  return {
    type: "message",
    id: "u",
    role: "user",
    content: [{ type: "text", text }],
    ts: 0,
  } as Event;
}

describe("lastAssistantText", () => {
  it("extracts the newest assistant reply", () => {
    expect(lastAssistantText([user("q"), assistant("answer one"), user("q2"), assistant("answer two")])).toBe("answer two");
  });

  it("skips textless assistant messages (aborted or tool-only turns)", () => {
    expect(lastAssistantText([user("q"), assistant("good answer"), user("q2"), assistant("")])).toBe("good answer");
  });

  it("skips whitespace-only text", () => {
    expect(lastAssistantText([user("q"), assistant("real"), assistant("   \n  ")])).toBe("real");
  });

  it("concatenates multiple text blocks in one message", () => {
    const ev = {
      type: "message",
      id: "a",
      role: "assistant",
      ts: 0,
      content: [{ type: "text", text: "part one " }, { type: "reasoning", text: "hidden" } as never, { type: "text", text: "part two" }],
    } as Event;
    expect(lastAssistantText([user("q"), ev])).toBe("part one part two");
  });

  it("returns undefined with no assistant messages", () => {
    expect(lastAssistantText([user("hello")])).toBeUndefined();
    expect(lastAssistantText([])).toBeUndefined();
  });

  it("trims surrounding whitespace", () => {
    expect(lastAssistantText([user("q"), assistant("  padded  ")])).toBe("padded");
  });
});
