import { describe, expect, it } from "vitest";
import { shouldPushUndoSnapshot, typingChainContinues } from "../src/ui/inputUndo.js";

describe("shouldPushUndoSnapshot (word coalescing)", () => {
  it("non-typing mutations are always atomic", () => {
    expect(shouldPushUndoSnapshot(undefined, true)).toBe(true);
    expect(shouldPushUndoSnapshot(undefined, false)).toBe(true);
  });

  it("same-word typing coalesces — no push mid-word", () => {
    expect(shouldPushUndoSnapshot("a", true)).toBe(false);
  });

  it("a broken chain pushes — first char of a new word", () => {
    expect(shouldPushUndoSnapshot("a", false)).toBe(true);
  });

  it("whitespace always pushes — undo removes space+word together", () => {
    expect(shouldPushUndoSnapshot(" ", true)).toBe(true);
    expect(shouldPushUndoSnapshot("\n", true)).toBe(true);
  });

  it("multi-char inserts (paste/chunk) are atomic units", () => {
    expect(shouldPushUndoSnapshot("hello paste", true)).toBe(true);
    expect(shouldPushUndoSnapshot("ab", false)).toBe(true);
  });
});

describe("typingChainContinues", () => {
  it("continues only for single non-whitespace chars", () => {
    expect(typingChainContinues("a")).toBe(true);
    expect(typingChainContinues(" ")).toBe(false);
    expect(typingChainContinues("ab")).toBe(false);
    expect(typingChainContinues(undefined)).toBe(false);
  });
});
