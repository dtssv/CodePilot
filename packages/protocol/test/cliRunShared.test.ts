// cliRunShared pure logic: run-flag resolution semantics (yolo precedence,
// --json alias, max-turns validation) and the AssistantBuffer seal/snapshot
// contract that --json consumers depend on for the final result.

import { describe, expect, it } from "vitest";

import { AssistantBuffer, parseOutputSchema, resolveRunFlags, safeJson, truncate } from "../src/cli/cliRunShared.js";

describe("resolveRunFlags", () => {
  it("--yolo flag forces yolo permission mode", () => {
    const out = resolveRunFlags({ yolo: true });
    expect(out.yolo).toBe(true);
    expect(out.permissionMode).toBe("yolo");
  });

  it("--permission-mode yolo alone also resolves yolo", () => {
    const out = resolveRunFlags({ "permission-mode": "yolo" });
    expect(out.yolo).toBe(true);
  });

  it("explicit non-yolo mode passes through", () => {
    const out = resolveRunFlags({ "permission-mode": "auto-edit" });
    expect(out.permissionMode).toBe("auto-edit");
    expect(out.yolo).toBe(false);
  });

  it("--output-format parses explicitly", () => {
    expect(resolveRunFlags({ "output-format": "json" }).format).toBe("json");
    expect(resolveRunFlags({ "output-format": "stream-json" }).format).toBe("stream-json");
  });

  it("legacy --json boolean maps to stream-json", () => {
    expect(resolveRunFlags({ json: true }).format).toBe("stream-json");
  });

  it("explicit output-format wins over the --json alias", () => {
    expect(resolveRunFlags({ "output-format": "text", json: true }).format).toBe("text");
  });

  it("max-turns parses numeric strings and rejects non-finite", () => {
    expect(resolveRunFlags({ "max-turns": "25" }).maxTurns).toBe(25);
    expect(resolveRunFlags({ "max-turns": "abc" }).maxTurns).toBeUndefined();
  });

  it("non-TTY default permission mode is auto-edit, never a deadlocking ask", () => {
    const out = resolveRunFlags({});
    expect(process.stdin.isTTY ? out.permissionMode === "ask" : out.permissionMode === "auto-edit").toBe(true);
  });

  it("--resume and --output-schema resolve onto the run flags", () => {
    const out = resolveRunFlags({
      resume: "sess_1",
      "output-schema": '{"type":"object","properties":{"ok":{"type":"boolean"}}}',
    });
    expect(out.resume).toBe("sess_1");
    expect(out.responseFormat).toEqual({
      name: "output",
      schema: { type: "object", properties: { ok: { type: "boolean" } } },
    });
  });
});

describe("parseOutputSchema", () => {
  it("accepts a named envelope", () => {
    expect(parseOutputSchema('{"name":"answer","schema":{"type":"string"},"strict":false}')).toEqual({
      name: "answer",
      schema: { type: "string" },
      strict: false,
    });
  });

  it("rejects non-JSON", () => {
    expect(() => parseOutputSchema("not-json")).toThrow(/JSON/);
  });
});

describe("truncate", () => {
  it("short strings pass through untouched", () => {
    expect(truncate("abc", 5)).toBe("abc");
  });

  it("long strings cut at the limit with an ellipsis", () => {
    expect(truncate("abcdefgh", 4)).toBe("abcd…");
  });
});

describe("safeJson", () => {
  it("serializes normal values", () => {
    expect(safeJson({ a: 1 })).toBe('{"a":1}');
  });

  it("circular structures fall back to String() rather than throwing", () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(typeof safeJson(cyc)).toBe("string");
  });
});

describe("AssistantBuffer", () => {
  it("snapshot before any seal returns the in-progress text", () => {
    const buf = new AssistantBuffer();
    buf.push("partial");
    expect(buf.snapshot()).toBe("partial");
  });

  it("sealFinal promotes the completed message; new text starts fresh", () => {
    const buf = new AssistantBuffer();
    buf.push("first answer");
    buf.sealFinal();
    buf.push("sec");
    expect(buf.snapshot()).toBe("sec");
  });

  it("snapshot after seal with empty current returns the last final", () => {
    const buf = new AssistantBuffer();
    buf.push("final answer");
    buf.sealFinal();
    expect(buf.snapshot()).toBe("final answer");
  });

  it("reset clears in-progress but keeps nothing stale", () => {
    const buf = new AssistantBuffer();
    buf.push("draft");
    buf.reset();
    expect(buf.snapshot()).toBe("");
  });
});
