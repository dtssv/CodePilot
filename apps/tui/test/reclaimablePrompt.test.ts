// Cancel-time reclaim eligibility: cancelling a turn before the model
// produced anything means the prompt was never really answered, so it can
// go back into the composer instead of dying as an empty bubble.

import { describe, it, expect } from "vitest";
import { reclaimablePrompt, type Row } from "../src/ui/state.js";

function user(id: string, text: string, steer = false): Row {
  return { kind: "user", id, text, ...(steer ? { steer: true as const } : {}) };
}
function assistant(): Row {
  return {
    kind: "assistant",
    msg: { role: "assistant", text: "hi", blocks: [] } as never,
  };
}
function tool(): Row {
  return { kind: "tool", tool: { name: "bash" } as never };
}
function plan(): Row {
  return { kind: "plan", plan: [], at: 1 };
}
function usage(): Row {
  return { kind: "usage", usage: { input: 1, output: 1 }, at: 1 };
}

describe("reclaimablePrompt", () => {
  it("a prompt with nothing after it is reclaimable", () => {
    const rows: Row[] = [user("m1", "fix the bug")];
    expect(reclaimablePrompt(rows)).toEqual({ id: "m1", text: "fix the bug" });
  });

  it("the LATEST prompt is the target when earlier turns completed", () => {
    const rows: Row[] = [user("m1", "first"), assistant(), user("m2", "second")];
    expect(reclaimablePrompt(rows)).toEqual({ id: "m2", text: "second" });
  });

  it("assistant text after the prompt makes it permanent", () => {
    const rows: Row[] = [user("m1", "q"), assistant()];
    expect(reclaimablePrompt(rows)).toBeUndefined();
  });

  it("a tool call after the prompt makes it permanent", () => {
    const rows: Row[] = [user("m1", "q"), tool()];
    expect(reclaimablePrompt(rows)).toBeUndefined();
  });

  it("a plan after the prompt makes it permanent — the model wrote something", () => {
    const rows: Row[] = [user("m1", "q"), plan()];
    expect(reclaimablePrompt(rows)).toBeUndefined();
  });

  it("infrastructure noise (usage rows) does not count as output", () => {
    const rows: Row[] = [user("m1", "q"), usage()];
    expect(reclaimablePrompt(rows)).toEqual({ id: "m1", text: "q" });
  });

  it("steer rows are skipped when scanning for the prompt", () => {
    const rows: Row[] = [user("m1", "real prompt"), user("s1", "also do this", true)];
    // The steer rides the in-flight turn; the reclaimable prompt is the one
    // that started it, and the steer row itself is not model output.
    expect(reclaimablePrompt(rows)).toEqual({ id: "m1", text: "real prompt" });
  });

  it("empty transcript has nothing to reclaim", () => {
    expect(reclaimablePrompt([])).toBeUndefined();
  });
});
