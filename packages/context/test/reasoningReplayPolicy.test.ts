// Context estimates mirror each provider dialect's reasoning replay rule so
// historical thinking does not trigger compaction when the wire drops it.

import { describe, expect, it } from "vitest";
import { estimateEventTokens } from "../src/geometry.js";
import type { Event } from "@codepilot/contracts/events.js";

const est = (s: string) => s.length;

function msg(role: "user" | "assistant", blocks: unknown[]): Event {
  return { type: "message", id: `${role}-${Math.random()}`, role, content: blocks } as unknown as Event;
}

const userOld = msg("user", [{ type: "text", text: "old" }]);
const oldAssistant = msg("assistant", [
  { type: "reasoning", text: "r".repeat(100), signature: "s".repeat(20), id: "rs_old" },
  { type: "text", text: "answer" },
]);
const userNew = msg("user", [{ type: "text", text: "new" }]);
const currentAssistant = msg("assistant", [
  { type: "reasoning", text: "c".repeat(30), signature: "k".repeat(10), id: "rs_new" },
  { type: "text", text: "ans" },
]);

const events = [userOld, oldAssistant, userNew, currentAssistant];
const baseText = estimateEventTokens(
  events.map((e) => (e.type === "message" ? { ...e, content: e.content.filter((b) => b.type !== "reasoning") } : e)),
  est,
  "full",
);

describe("reasoning replay policies", () => {
  it("full counts every block's text and signature", () => {
    // Two joined assistant blocks add one newline each beyond the stripped base.
    expect(estimateEventTokens(events, est, "full")).toBe(baseText + 100 + 20 + 30 + 10 + 2);
  });

  it("signed counts only signed reasoning (Anthropic)", () => {
    const unsigned = msg("assistant", [{ type: "reasoning", text: "u".repeat(200) }]);
    expect(estimateEventTokens(events, est, "signed")).toBe(baseText + 100 + 20 + 30 + 10 + 2);
    expect(estimateEventTokens([...events, unsigned], est, "signed")).toBe(baseText + 100 + 20 + 30 + 10 + 2);
  });

  it("encrypted requires both id and signature and counts the item id (Responses)", () => {
    const signedNoId = msg("assistant", [{ type: "reasoning", text: "x".repeat(50), signature: "sig" }]);
    expect(estimateEventTokens([...events, signedNoId], est, "encrypted")).toBe(
      baseText + 100 + 20 + "rs_old".length + 30 + 10 + "rs_new".length + 2,
    );
  });

  it("current-turn drops earlier turns and signatures (Chat Completions)", () => {
    expect(estimateEventTokens(events, est, "current-turn")).toBe(baseText + 30 + 2);
  });

  it("current-turn with no user message conservatively counts existing reasoning", () => {
    const only = [oldAssistant];
    expect(estimateEventTokens(only, est, "current-turn")).toBeGreaterThan(100);
  });
});
