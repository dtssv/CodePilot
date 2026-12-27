import { describe, expect, it } from "vitest";
import { expandPasteTokens, parsePasteChunk, pasteCollapse, pasteTokenLabel } from "../src/ui/pasteTokens.js";

describe("parsePasteChunk", () => {
  it("extracts content from a complete bracketed paste as ink delivers it", () => {
    // ink strips only the leading ESC: "[200~…\x1b[201~" is the real shape.
    const r = parsePasteChunk("[200~line one\nline two\x1b[201~");
    expect(r).toEqual({
      content: "line one\nline two",
      complete: true,
      rest: "",
    });
  });

  it("flags chunked delivery missing the end marker", () => {
    const r = parsePasteChunk("[200~partial content");
    expect(r?.complete).toBe(false);
    expect(r?.content).toBe("partial content");
  });

  it("returns null for ordinary typing", () => {
    expect(parsePasteChunk("hello world")).toBeNull();
    expect(parsePasteChunk("\n")).toBeNull();
    expect(parsePasteChunk("[200~ish not a paste\x1b[201~extra".slice(1))).toBeNull();
  });

  it("handles empty pastes", () => {
    const r = parsePasteChunk("[200~\x1b[201~");
    expect(r?.content).toBe("");
  });
});

describe("pasteCollapse", () => {
  it("collapses multiline pastes with a line count", () => {
    expect(pasteCollapse("a\nb\nc")).toEqual({ kind: "lines", lines: 2 });
  });

  it("collapses long single-line pastes with a char count", () => {
    expect(pasteCollapse("x".repeat(300))).toEqual({
      kind: "chars",
      chars: 300,
    });
  });

  it("inserts short single-line pastes inline", () => {
    expect(pasteCollapse("just a sentence")).toBeNull();
  });
});

describe("pasteTokenLabel", () => {
  it("renders line and char forms", () => {
    expect(pasteTokenLabel(1, { kind: "lines", lines: 12 })).toBe("[paste #1 +12 lines]");
    expect(pasteTokenLabel(2, { kind: "chars", chars: 500 })).toBe("[paste #2 500 chars]");
  });
});

describe("expandPasteTokens", () => {
  it("expands stored content in place", () => {
    const store = new Map([[1, "real pasted\ncontent"]]);
    expect(expandPasteTokens("before [paste #1 +1 lines] after", store)).toBe("before real pasted\ncontent after");
  });

  it("leaves orphaned tokens untouched", () => {
    expect(expandPasteTokens("has [paste #9 +2 lines] typed", new Map())).toBe("has [paste #9 +2 lines] typed");
  });

  it("expands multiple distinct tokens", () => {
    const store = new Map([
      [1, "first"],
      [2, "second"],
    ]);
    expect(expandPasteTokens("[paste #1 +1 lines] and [paste #2 300 chars]", store)).toBe("first and second");
  });
});
