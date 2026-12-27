import { describe, expect, it } from "vitest";
import { parentForkCut } from "../src/format.js";
import { assembleForkChain, parseSessionLines } from "../src/forkMerge.js";

function parentText(extra: string[] = []): string {
  const lines = [
    JSON.stringify({ type: "format", version: 1 }),
    JSON.stringify({ type: "message", id: "m1", role: "user", content: "one" }),
    JSON.stringify({
      type: "message",
      id: "m2",
      role: "assistant",
      content: "two",
    }),
    ...extra,
  ];
  return `${lines.join("\n")}\n`;
}

describe("physical fork cut", () => {
  it("keeps the child prefix after the parent appends, rewinds, or grows", () => {
    const frozen = parentText();
    const cut = parentForkCut(frozen);
    const childOrigin = {
      sessionId: "parent",
      atByteOffset: cut.atByteOffset,
      atEventSeq: cut.atEventSeq,
      fullHistory: true,
    };
    const childRaw = `${JSON.stringify({ type: "format", version: 1, forkedFrom: childOrigin })}\n`;

    const grown = parentText([
      JSON.stringify({
        type: "message",
        id: "m3",
        role: "user",
        content: "after-fork",
      }),
      JSON.stringify({ type: "rewind", id: "rw1" }),
      JSON.stringify({ type: "compaction", id: "c1", summary: "later" }),
    ]);

    const assembled = assembleForkChain(
      [
        {
          id: "parent",
          rawText: grown,
          parsed: parseSessionLines(grown),
          leaf: "",
        },
        {
          id: "child",
          rawText: childRaw,
          parsed: parseSessionLines(childRaw),
          leaf: "",
        },
      ],
      (events) => events,
    );
    expect(assembled.events.map((e) => (e as { id?: string }).id)).toEqual(["m1", "m2"]);
    expect(assembled.inheritedCount).toBe(2);
  });

  it("still reads a legacy fork that only recorded atEventIndex", () => {
    const grown = parentText([
      JSON.stringify({
        type: "message",
        id: "m3",
        role: "user",
        content: "after-fork",
      }),
    ]);
    const childRaw = `${JSON.stringify({
      type: "format",
      version: 1,
      forkedFrom: { sessionId: "parent", atEventIndex: 2, fullHistory: true },
    })}\n`;
    const assembled = assembleForkChain(
      [
        {
          id: "parent",
          rawText: grown,
          parsed: parseSessionLines(grown),
          leaf: "",
        },
        {
          id: "child",
          rawText: childRaw,
          parsed: parseSessionLines(childRaw),
          leaf: "",
        },
      ],
      (events) => events,
    );
    expect(assembled.events.map((e) => (e as { id?: string }).id)).toEqual(["m1", "m2"]);
  });
});
