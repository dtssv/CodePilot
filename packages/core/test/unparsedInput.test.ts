import { describe, expect, it } from "vitest";
import { makeUnparsedInput, readUnparsedInput, UNPARSED_INPUT_TYPE } from "@codepilot/contracts/unparsedInput.js";
import { hasUnparsedInput } from "@codepilot/agentloop/agent-resume.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";

function tc(input: unknown): ToolUseBlock {
  return { type: "tool_use", id: "t1", name: "x", input } as ToolUseBlock;
}

describe("unparsed tool input typed representation", () => {
  it("round-trips the typed sentinel", () => {
    const u = makeUnparsedInput('{"broken": ');
    expect(u.$type).toBe(UNPARSED_INPUT_TYPE);
    expect(readUnparsedInput(u)).toBe('{"broken": ');
    expect(hasUnparsedInput(tc(u))).toBe(true);
  });

  it("recognises the legacy single-key {__raw} shape from persisted transcripts", () => {
    expect(readUnparsedInput({ __raw: "raw text" })).toBe("raw text");
    expect(hasUnparsedInput(tc({ __raw: "raw text" }))).toBe(true);
  });

  it("detects multi-key legacy variants — the pre-typed detector's evasion hole", () => {
    // Regression: the shape-guessing detector required exactly one key, so
    // {__raw, extra} evaded the malformed-call guard and executed as input.
    expect(hasUnparsedInput(tc({ __raw: "raw", extra: 1 }))).toBe(true);
  });

  it("detects tagged sentinels regardless of additional keys", () => {
    expect(hasUnparsedInput(tc({ ...makeUnparsedInput("r"), extra: 1 }))).toBe(true);
  });

  it("returns null for normally-parsed argument objects", () => {
    expect(readUnparsedInput({ command: "ls" })).toBeNull();
    expect(readUnparsedInput(null)).toBeNull();
    expect(readUnparsedInput("string")).toBeNull();
    expect(hasUnparsedInput(tc({ command: "ls" }))).toBe(false);
  });
});
