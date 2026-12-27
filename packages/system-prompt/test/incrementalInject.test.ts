import { describe, expect, it } from "vitest";
import { diffVolatileInjections, hashVolatileText, latestInjectionHashes, renderInjectedVolatile } from "../src/incrementalInject.js";

describe("incremental volatile injection", () => {
  it("emits no delta when every channel hash is unchanged", () => {
    const sections = [
      { name: "runtime", text: "<runtime>\nmode: agent\n</runtime>" },
      { name: "plan", text: "<plan>\nship\n</plan>" },
    ];
    const previous = new Map(sections.map((s) => [s.name, hashVolatileText(s.text)]));
    expect(diffVolatileInjections(previous, sections)).toEqual([]);
  });

  it("emits only the changed channel", () => {
    const previous = new Map([
      ["runtime", hashVolatileText("old")],
      ["plan", hashVolatileText("plan")],
    ]);
    const deltas = diffVolatileInjections(previous, [
      { name: "runtime", text: "new" },
      { name: "plan", text: "plan" },
    ]);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.channel).toBe("runtime");
    expect(deltas[0]!.text).toBe("new");
  });

  it("clears a channel that disappeared from the current tail", () => {
    const previous = new Map([
      ["runtime", hashVolatileText("runtime")],
      ["relevant_memories", hashVolatileText("<relevant_memories>old</relevant_memories>")],
    ]);
    const deltas = diffVolatileInjections(previous, [{ name: "runtime", text: "runtime" }]);
    expect(deltas).toEqual([{ channel: "relevant_memories", hash: hashVolatileText(""), text: "" }]);
  });

  it("replays the latest text per channel in first-seen order", () => {
    const events = [
      {
        type: "context_injection",
        channel: "runtime",
        hash: "a",
        text: "runtime-1",
      },
      { type: "context_injection", channel: "plan", hash: "b", text: "plan-1" },
      {
        type: "context_injection",
        channel: "runtime",
        hash: "c",
        text: "runtime-2",
      },
    ];
    expect(latestInjectionHashes(events).get("runtime")).toBe("c");
    expect(renderInjectedVolatile(events)).toBe("runtime-2\n\nplan-1");
  });

  it("omits cleared channels from the replayed tail", () => {
    const events = [
      {
        type: "context_injection",
        channel: "runtime",
        hash: "a",
        text: "runtime",
      },
      {
        type: "context_injection",
        channel: "relevant_memories",
        hash: "b",
        text: "notes",
      },
      {
        type: "context_injection",
        channel: "relevant_memories",
        hash: "c",
        text: "",
      },
    ];
    expect(renderInjectedVolatile(events)).toBe("runtime");
  });
});
