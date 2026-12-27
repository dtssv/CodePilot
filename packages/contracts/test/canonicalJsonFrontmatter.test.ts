// Leaf-ownership characterization for canonicalJson + frontmatter.
// canonicalJson is the integrity foundation of audit chains and replay
// fingerprints: logically-equal values MUST hash identically regardless of
// insertion order, and the serialization must never reorder arrays.
import { describe, expect, test } from "vitest";
import { canonicalJson } from "../src/canonicalJson.js";
import { frontmatterLines, stripQuotes, parseFlowList, matchKeyLine } from "../src/frontmatter.js";

describe("canonicalJson — hash-integrity invariants", () => {
  test("insertion order never affects the serialization", () => {
    const a = canonicalJson({ x: 1, y: 2, z: { b: 1, a: 2 } });
    const b = canonicalJson({ z: { a: 2, b: 1 }, y: 2, x: 1 });
    expect(a).toBe(b);
  });

  test("arrays keep their order — [1,2] and [2,1] must NOT hash identically", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  test("nesting depth composes recursively", () => {
    const out = canonicalJson({
      outer: { inner: { deep: [3, { k2: 1, k1: 2 }] } },
    });
    expect(out).toBe('{"outer":{"inner":{"deep":[3,{"k1":2,"k2":1}]}}}');
  });

  test("primitives and null round-trip through JSON.stringify semantics", () => {
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson(42)).toBe("42");
    expect(canonicalJson("s")).toBe('"s"');
    expect(canonicalJson(true)).toBe("true");
  });
});

describe("frontmatter — parsing edge semantics", () => {
  test("frontmatterLines extracts the block only when the document opens with ---", () => {
    expect(frontmatterLines("---\nkey: value\n---\nbody")).toEqual(["key: value"]);
    expect(frontmatterLines("no frontmatter here")).toBeNull();
    expect(frontmatterLines("text first\n---\nkey: value\n---")).toBeNull();
  });

  test("stripQuotes removes matched quote pairs only", () => {
    expect(stripQuotes('"double"')).toBe("double");
    expect(stripQuotes("'single'")).toBe("single");
    expect(stripQuotes("bare")).toBe("bare");
    expect(stripQuotes("\"mismatched'")).toBe("\"mismatched'");
  });

  test("parseFlowList parses bracketed comma lists, null otherwise", () => {
    expect(parseFlowList("[a, b, c]")).toEqual(["a", "b", "c"]);
    expect(parseFlowList("not-a-list")).toBeNull();
    expect(parseFlowList("[]")).toEqual([]);
  });

  test("matchKeyLine matches 'key: value' and captures both sides", () => {
    expect(matchKeyLine("description: some text")).toEqual({
      key: "description",
      value: "some text",
    });
    expect(matchKeyLine("- not a key line")).toBeNull();
  });
});
