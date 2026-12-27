// Search-triggered expansion matching: a folded step group/item opens when
// the find query hits any of its tool's searchable text — name, input, or
// result — regardless of whether that text is currently rendered.

import { describe, expect, it } from "vitest";
import { toolMatchesQuery } from "../src/state/toolSearch.js";

function tool(over: Record<string, unknown> = {}) {
  return {
    id: "t1",
    name: "bash",
    input: { command: "ls -la" },
    status: "ok" as const,
    result: "total 42\ndrwxr-xr-x  src",
    ...over,
  };
}

describe("toolMatchesQuery", () => {
  it("hits tool result text even when the detail fold is closed", () => {
    expect(toolMatchesQuery(tool() as never, "total 42", false)).toBe(true);
  });

  it("hits serialized input fields", () => {
    expect(toolMatchesQuery(tool() as never, "ls -la", false)).toBe(true);
    expect(
      toolMatchesQuery(
        tool({
          name: "write_file",
          input: { path: "src/x.ts", content: "const alpha = 1" },
        }) as never,
        "alpha",
        false,
      ),
    ).toBe(true);
  });

  it("hits the tool name itself", () => {
    expect(toolMatchesQuery(tool() as never, "bash", false)).toBe(true);
  });

  it("case-insensitive by default, strict when caseSensitive", () => {
    expect(toolMatchesQuery(tool() as never, "TOTAL 42", false)).toBe(true);
    expect(toolMatchesQuery(tool() as never, "TOTAL 42", true)).toBe(false);
    expect(toolMatchesQuery(tool() as never, "total 42", true)).toBe(true);
  });

  it("misses unrelated queries and empty query never matches", () => {
    expect(toolMatchesQuery(tool() as never, "nonexistent-needle", false)).toBe(false);
    expect(toolMatchesQuery(tool() as never, "", false)).toBe(false);
  });

  it("hits live output tails of running tools", () => {
    expect(
      toolMatchesQuery(
        tool({
          status: "running",
          result: undefined,
          liveOutput: { tail: "compiling module zzz", truncated: true },
        }) as never,
        "module zzz",
        false,
      ),
    ).toBe(true);
  });

  it("never throws on circular or null input", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => toolMatchesQuery(tool({ input: circular }) as never, "zzz-absent", false)).not.toThrow();
    expect(toolMatchesQuery(tool({ input: null, result: "", name: "noop" }) as never, "x", false)).toBe(false);
  });
});
