import { describe, expect, it } from "vitest";
import { escapeRegExp, findInText } from "../src/state/domFind.js";

describe("escapeRegExp", () => {
  it("escapes every regex metacharacter", () => {
    expect(escapeRegExp("a.b*c")).toBe("a\\.b\\*c");
    expect(escapeRegExp("[x](y)")).toBe("\\[x\\]\\(y\\)");
    expect(escapeRegExp("plain-query_1")).toBe("plain-query_1");
  });
});

describe("findInText", () => {
  it("finds literal, non-overlapping, case-insensitive hits", () => {
    expect(findInText("Foo foo FOO", "foo")).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 11 },
    ]);
    // Non-overlapping: "aa" in "aaaa" yields two hits, not three.
    expect(findInText("aaaa", "aa")).toHaveLength(2);
  });

  it("treats the query literally instead of as a regex", () => {
    // A naive `new RegExp(query)` would match "axb" here.
    expect(findInText("a.b axb", "a.b")).toEqual([{ start: 0, end: 3 }]);
    expect(findInText("a+b aab", "a+b")).toEqual([{ start: 0, end: 3 }]);
  });

  it("honours case sensitivity and rejects empty queries", () => {
    expect(findInText("Foo foo", "foo", { caseSensitive: true })).toEqual([{ start: 4, end: 7 }]);
    expect(findInText("anything", "")).toEqual([]);
  });

  it("keeps offsets valid for multi-byte characters", () => {
    expect(findInText("中文 foo 中文", "foo")).toEqual([{ start: 3, end: 6 }]);
    // Emoji are surrogate pairs: slicing with these offsets must reproduce the
    // exact source substring (the transcript is full of CJK + emoji).
    const text = "🚀 Deploy 🚀 deploy";
    const hits = findInText(text, "deploy");
    expect(hits.map((h) => text.slice(h.start, h.end))).toEqual(["Deploy", "deploy"]);
  });
});
