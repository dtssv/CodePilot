import { describe, expect, it } from "vitest";
import { StreamingJsonParser, RootStringTracker, type JsonChange } from "../src/index.js";

function feedAll(parser: StreamingJsonParser, text: string, pieceSize = 1): JsonChange[] {
  const all: JsonChange[] = [];
  for (let i = 0; i < text.length; i += pieceSize) {
    all.push(...parser.append(text.slice(i, i + pieceSize)));
  }
  return all;
}

describe("StreamingJsonParser snapshots", () => {
  it("parses a complete document fed byte by byte identically to JSON.parse", () => {
    const doc = JSON.stringify({
      path: "src/x.ts",
      content: "line one\nline two\n",
      nested: { a: [1, 2, { b: true }], c: null },
      num: -12.5e3,
    });
    const parser = new StreamingJsonParser();
    feedAll(parser, doc);
    expect(parser.snapshot()).toEqual(JSON.parse(doc));
  });

  it("shows the characters of an unterminated string read so far", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"path":"src/xy');
    expect(parser.snapshot()).toEqual({ path: "src/xy" });
  });

  it("shows the members of an unterminated container read so far", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"a":1,"b":[2,3');
    expect(parser.snapshot()).toEqual({ a: 1, b: [2, 3] });
  });

  it("omits a member whose key or value has not started", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"a":1,"b"');
    expect(parser.snapshot()).toEqual({ a: 1 });
    parser.append(":");
    expect(parser.snapshot()).toEqual({ a: 1 });
  });

  it("holds back an unterminated escape until it completes", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"s":"ab\\u00');
    expect((parser.snapshot() as { s: string }).s).toBe("ab");
    parser.append('41"');
    expect((parser.snapshot() as { s: string }).s).toBe("abA");
  });

  it("decodes simple escapes mid-stream", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"s":"a\\nb\\t\\"q\\""}');
    expect((parser.snapshot() as { s: string }).s).toBe('a\nb\t"q"');
  });

  it("shows an unterminated literal once it is a prefix of true/false/null", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"v":tr');
    expect(parser.snapshot()).toEqual({ v: true });
    const parser2 = new StreamingJsonParser();
    parser2.append('{"v":xyz');
    expect(parser2.snapshot()).toEqual({});
  });

  it("shows an unterminated number when the digits form one", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"n":12.5');
    expect(parser.snapshot()).toEqual({ n: 12.5 });
  });

  it("ignores an exponent without digits in a pending number", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"n":12e');
    expect(parser.snapshot()).toEqual({ n: 12 });
    parser.append("+");
    expect(parser.snapshot()).toEqual({ n: 12 });
    parser.append("3");
    expect(parser.snapshot()).toEqual({ n: 12e3 });
  });

  it("keeps invalid escapes as literal text and never throws", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"s":"a\\db"}');
    expect((parser.snapshot() as { s: string }).s).toBe("a\\db");
  });

  it("tolerates missing commas and colons", () => {
    const parser = new StreamingJsonParser();
    feedAll(parser, '{"a":1 "b":2}');
    expect(parser.snapshot()).toEqual({ a: 1, b: 2 });
    const parser2 = new StreamingJsonParser();
    feedAll(parser2, '{"a" 1}');
    expect(parser2.snapshot()).toEqual({ a: 1 });
  });

  it("ignores text after the root value", () => {
    const parser = new StreamingJsonParser();
    feedAll(parser, '{"a":1} garbage {"b":2}');
    expect(parser.snapshot()).toEqual({ a: 1 });
  });

  it("stores __proto__ as an own member rather than the prototype", () => {
    const parser = new StreamingJsonParser();
    feedAll(parser, '{"__proto__":{"x":1}}');
    const snap = parser.snapshot() as Record<string, unknown>;
    expect(Object.hasOwn(snap, "__proto__")).toBe(true);
    expect((snap as { __proto__: { x: number } }).__proto__).toEqual({ x: 1 });
  });

  it("snapshots never change once returned", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"content":"abc');
    const first = parser.snapshot() as { content: string };
    parser.append("defgh");
    const second = parser.snapshot() as { content: string };
    expect(first.content).toBe("abc");
    expect(second.content).toBe("abcdefgh");
    expect(first).not.toBe(second);
  });
});

describe("StreamingJsonParser change sets", () => {
  it("sets a new string once with its first text and appends extensions", () => {
    const parser = new StreamingJsonParser();
    const c1 = parser.append('{"path":"ab');
    const c2 = parser.append("cd");
    expect(c1).toEqual([
      { kind: "set", path: [], value: {} },
      { kind: "set", path: ["path"], value: "ab" },
    ]);
    expect(c2).toEqual([{ kind: "append", path: ["path"], text: "cd" }]);
  });

  it("merges consecutive appends of one piece into one change", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"s":"');
    const c = parser.append("abcdef");
    expect(c).toEqual([{ kind: "append", path: ["s"], text: "abcdef" }]);
  });

  it("closes a string when its quote arrives — the finality signal", () => {
    const parser = new StreamingJsonParser();
    parser.append('{"path":"abc');
    const c = parser.append('def","x":1}');
    expect(c).toEqual([
      { kind: "append", path: ["path"], text: "def" },
      { kind: "close", path: ["path"] },
      { kind: "set", path: ["x"], value: 1 },
      { kind: "close", path: [] },
    ]);
  });

  it("closes containers when their bracket arrives", () => {
    const parser = new StreamingJsonParser();
    const c = parser.append('{"a":[1,2]}');
    expect(c).toContainEqual({ kind: "close", path: ["a"] });
    expect(c).toContainEqual({ kind: "close", path: [] });
  });

  it("reports array elements by index", () => {
    const parser = new StreamingJsonParser();
    const c = parser.append('{"a":["x"]}');
    expect(c).toContainEqual({ kind: "set", path: ["a", 0], value: "x" });
  });

  it("does not report unterminated numbers until they end", () => {
    const parser = new StreamingJsonParser();
    const c = parser.append('{"n":12');
    expect(c.filter((x) => x.kind === "set" && x.path[0] === "n")).toEqual([]);
    const c2 = parser.append("}");
    expect(c2).toContainEqual({ kind: "set", path: ["n"], value: 12 });
  });

  it("reports a too-deep container as one whole-value set when it closes", () => {
    let depth = "";
    for (let i = 0; i < 40; i++) depth += '{"x":';
    const doc = depth + "1" + "}".repeat(40);
    const parser = new StreamingJsonParser();
    const changes = feedAll(parser, doc, 7);
    // Nothing at depth 33+ inside; some whole-value set must appear at the
    // depth-32 boundary when it closes.
    const deepSets = changes.filter(
      (c) => c.kind === "set" && c.path.length === 32,
    );
    expect(deepSets.length).toBeGreaterThan(0);
    expect(parser.snapshot()).toEqual(JSON.parse(doc));
  });
});

describe("StreamingJsonParser cost model", () => {
  it("stays linear across a megabyte stream of small pieces", () => {
    // One large open object with one large string member: the hostile shape
    // for naive reparse-per-piece designs.
    const body = "x".repeat(1024 * 1024);
    const doc = `{"content":"${body}"}`;
    const parser = new StreamingJsonParser();
    const started = performance.now();
    for (let i = 0; i < doc.length; i += 512) {
      parser.append(doc.slice(i, i + 512));
      parser.snapshot();
    }
    const elapsed = performance.now() - started;
    // Generous ceiling for shared CI hardware; the failure mode being guarded
    // is quadratic growth, which costs minutes here, not fractions of a second.
    expect(elapsed).toBeLessThan(5000);
    expect((parser.snapshot() as { content: string }).content.length).toBe(1024 * 1024);
  });

  it("thousand-element open arrays do not degrade into quadratic copying", () => {
    const elements = Array.from({ length: 2000 }, (_, i) => i).join(",");
    const doc = `{"a":[${elements}]}`;
    const parser = new StreamingJsonParser();
    const started = performance.now();
    for (let i = 0; i < doc.length; i += 128) {
      parser.append(doc.slice(i, i + 128));
      parser.snapshot();
    }
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(5000);
    expect((parser.snapshot() as { a: number[] }).a.length).toBe(2000);
  });
});

describe("StreamingJsonParser fuzz tolerance", () => {
  it("never throws on arbitrary truncation of a document", () => {
    const doc = JSON.stringify({
      a: [1, "two", { b: null, c: [true, false] }],
      d: "esc\\aped\\n\\u0041",
      e: -1.5e10,
    });
    for (let cut = 0; cut <= doc.length; cut += 3) {
      const parser = new StreamingJsonParser();
      expect(() => feedAll(parser, doc.slice(0, cut), 2)).not.toThrow();
      parser.snapshot();
    }
  });

  it("never throws on malformed noise", () => {
    const noise = [
      "}}}}",
      '{"a":',
      '"unterminated',
      '{"\\u00',
      "[1,2,,3]",
      '{"a"::1}',
      "\\uZZZZ",
      '{"x":"\\',
      "nullnull",
      "{[}]}",
    ];
    for (const text of noise) {
      const parser = new StreamingJsonParser();
      expect(() => feedAll(parser, text)).not.toThrow();
      expect(() => parser.snapshot()).not.toThrow();
    }
  });
});

describe("RootStringTracker", () => {
  it("tracks a member from partial through closed", () => {
    const parser = new StreamingJsonParser();
    const tracker = new RootStringTracker();
    tracker.apply(parser.append('{"path":"src/x'));
    expect(tracker.get("path")).toEqual({ text: "src/x", closed: false });
    tracker.apply(parser.append('y.ts"'));
    expect(tracker.get("path")).toEqual({ text: "src/xy.ts", closed: true });
  });

  it("tracks members independently", () => {
    const parser = new StreamingJsonParser();
    const tracker = new RootStringTracker();
    tracker.apply(parser.append('{"path":"a/b.ts","content":"line1\\nli'));
    expect(tracker.get("path")).toEqual({ text: "a/b.ts", closed: true });
    expect(tracker.get("content")).toEqual({ text: "line1\nli", closed: false });
  });

  it("ignores non-string and deep members", () => {
    const parser = new StreamingJsonParser();
    const tracker = new RootStringTracker();
    tracker.apply(parser.append('{"n":42,"deep":{"s":"hidden"},"arr":["x"]}'));
    expect(tracker.get("n")).toBeUndefined();
    expect(tracker.get("deep")).toBeUndefined();
    expect(tracker.get("arr")).toBeUndefined();
    expect(tracker.get("s")).toBeUndefined();
  });

  it("handles key order independence — content before path", () => {
    const parser = new StreamingJsonParser();
    const tracker = new RootStringTracker();
    tracker.apply(parser.append('{"content":"big","path":"late.ts"}'));
    expect(tracker.get("path")).toEqual({ text: "late.ts", closed: true });
    expect(tracker.get("content")).toEqual({ text: "big", closed: true });
  });

  it("decodes escapes in tracked text", () => {
    const parser = new StreamingJsonParser();
    const tracker = new RootStringTracker();
    tracker.apply(parser.append('{"path":"C:\\\\x\\\\y.ts"}'));
    expect(tracker.get("path")).toEqual({ text: "C:\\x\\y.ts", closed: true });
  });
});
