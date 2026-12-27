import { describe, expect, it } from "vitest";
import { contentHasRuntimeContext } from "../src/runtimeContext.js";

describe("contentHasRuntimeContext", () => {
  it("detects the harness wrapper in string and structured text content", () => {
    expect(contentHasRuntimeContext("before <runtime_context>x</runtime_context>")).toBe(true);
    expect(
      contentHasRuntimeContext([
        { type: "text", text: "plain" },
        { type: "text", text: "<runtime_context>x</runtime_context>" },
      ]),
    ).toBe(true);
  });

  it("rejects other payloads without treating markup-looking objects as text", () => {
    expect(contentHasRuntimeContext("plain")).toBe(false);
    expect(contentHasRuntimeContext([{ type: "image", text: "<runtime_context>x</runtime_context>" }])).toBe(false);
    expect(contentHasRuntimeContext([{ type: "text" }])).toBe(false);
    expect(contentHasRuntimeContext(null)).toBe(false);
  });
});
