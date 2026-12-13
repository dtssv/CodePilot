// The turn-budget stub is a splice of head and tail around an omission
// marker. Both splice boundaries must land on line boundaries — a mid-line
// cut shows the model half a line of meaningless fragment at exactly the
// point where it must understand that content was removed.

import { describe, expect, it } from "vitest";
import { enforceToolResultBudget } from "@codepilot/agentloop/agent-toolBudget.js";

const LINES = Array.from({ length: 200 }, (_, i) => `L${i}: ${"pad".repeat(30)}`);
const BODY = LINES.join("\n");

async function shrink(body: string, budget = 10_000) {
  const out = await enforceToolResultBudget([{ content: body, name: "bash" }], async () => "art_0", budget);
  return out[0]!.content;
}

describe("turn-budget stub line discipline", () => {
  it("the head splice never ends mid-line", async () => {
    const stub = await shrink(BODY);
    const head = stub.slice(0, stub.indexOf("[...")).replace(/\n+$/, "");
    const headLines = head.split("\n");
    expect(LINES).toContain(headLines[headLines.length - 1]);
  });

  it("the tail splice never starts mid-line", async () => {
    const stub = await shrink(BODY);
    const tailStart = stub.indexOf("...]\n\n");
    expect(tailStart).toBeGreaterThan(-1);
    const tailFirst = stub.slice(tailStart + "...]\n\n".length).split("\n")[0]!;
    expect(LINES).toContain(tailFirst);
  });

  it("every line inside head and tail is a complete original line", async () => {
    const stub = await shrink(BODY);
    const [headPart, tailPart] = stub.split(/\n\n\[\.\.\.[\s\S]*?\.\.\.\]\n\n/);
    for (const line of (headPart ?? "").split("\n")) {
      if (line) expect(LINES).toContain(line);
    }
    for (const line of (tailPart ?? "").split("\n")) {
      if (line) expect(LINES).toContain(line);
    }
  });

  it("single-line giant content degrades to a char cut without snapping (nothing to snap to)", async () => {
    // No newlines at all: the snap helpers fall back to the raw budget cut,
    // which is correct — there is no line boundary to honor.
    const stub = await shrink("x".repeat(50_000));
    expect(stub).toContain("[...");
    expect(stub.length).toBeLessThan(10_000);
  });

  it("results already under budget are untouched", async () => {
    const small = LINES.slice(0, 5).join("\n");
    const out = await enforceToolResultBudget([{ content: small, name: "bash" }], async () => "art_0", 10_000);
    expect(out[0]!.content).toBe(small);
  });
});
