import { describe, expect, it } from "vitest";
import { browseStep, loadPromptHistory, rememberPrompt, type HistoryStore } from "../src/state/promptHistory.js";

function memStore(): HistoryStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
  };
}

describe("promptHistory", () => {
  it("remembers newest-first and dedupes repeats to the front", () => {
    const s = memStore();
    rememberPrompt("first", s);
    rememberPrompt("second", s);
    rememberPrompt("first", s);
    expect(loadPromptHistory(s)).toEqual(["first", "second"]);
  });

  it("blank prompts are never stored", () => {
    const s = memStore();
    rememberPrompt("   ", s);
    expect(loadPromptHistory(s)).toEqual([]);
  });

  it("corrupt payloads degrade to empty", () => {
    const s = memStore();
    s.setItem("codepilot.promptHistory", "{not json");
    expect(loadPromptHistory(s)).toEqual([]);
  });

  it("browse steps clamp older and fall off newer back to the draft", () => {
    const entries = ["newest", "older", "oldest"];
    expect(browseStep(entries, -1, -1)).toBe(0);
    expect(browseStep(entries, 0, -1)).toBe(1);
    expect(browseStep(entries, 1, -1)).toBe(2);
    expect(browseStep(entries, 2, -1)).toBe(2); // clamped at oldest
    expect(browseStep(entries, 2, 1)).toBe(1);
    expect(browseStep(entries, 0, 1)).toBe(-1); // back to draft
    expect(browseStep([], -1, -1)).toBe(-1);
  });
});
