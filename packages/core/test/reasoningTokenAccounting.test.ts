// Compaction pressure must match the wire: reasoning text is replayed every
// turn, and signed blocks also carry the signature blob. Counting neither
// undercounts thinking-heavy sessions — compaction triggers late and the
// kept tail overshoots the budget it was cut to.

import { describe, expect, it } from "vitest";

import { estimateEventTokens } from "@codepilot/context/geometry.js";
import type { Event } from "../src/types.js";

// 1 token per character — exact arithmetic, no estimator fuzz.
const estimate = (s: string) => s.length;

function assistant(blocks: unknown[]): Event {
  return {
    type: "message",
    id: "a1",
    role: "assistant",
    content: blocks,
  } as unknown as Event;
}

describe("reasoning token accounting", () => {
  it("counts signed reasoning text — it is replayed on the wire", () => {
    const withSigned = estimateEventTokens(
      [
        assistant([
          { type: "reasoning", text: "x".repeat(100), signature: "sig" },
          { type: "text", text: "answer" },
        ]),
      ],
      estimate,
    );
    const withoutReasoning = estimateEventTokens([assistant([{ type: "text", text: "answer" }])], estimate);
    expect(withSigned - withoutReasoning).toBeGreaterThanOrEqual(100);
  });

  it("counts the signature blob itself — it is wire payload too", () => {
    const signature = "s".repeat(200);
    const withSigned = estimateEventTokens([assistant([{ type: "reasoning", text: "", signature }])], estimate);
    expect(withSigned).toBeGreaterThanOrEqual(200);
  });

  it("counts unsigned reasoning text — Chat and Gemini replay it", () => {
    const short = estimateEventTokens(
      [
        assistant([
          { type: "reasoning", text: "x".repeat(100) },
          { type: "text", text: "answer" },
        ]),
      ],
      estimate,
    );
    const long = estimateEventTokens(
      [
        assistant([
          { type: "reasoning", text: "x".repeat(5000) },
          { type: "text", text: "answer" },
        ]),
      ],
      estimate,
    );
    expect(long - short).toBe(4900);
  });

  it("mixed signed and unsigned blocks count both texts plus the signature", () => {
    const tokens = estimateEventTokens(
      [
        assistant([
          { type: "reasoning", text: "u".repeat(500) },
          { type: "reasoning", text: "s".repeat(40), signature: "sig" },
        ]),
      ],
      estimate,
    );
    expect(tokens).toBeGreaterThanOrEqual(543);
  });
});
