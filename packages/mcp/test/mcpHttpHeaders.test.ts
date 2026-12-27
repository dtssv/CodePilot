import { describe, expect, it } from "vitest";
import { toolHeaderBindings, toolParamHeaders } from "../src/mcpHttpHeaders.js";

describe("MCP tool parameter headers", () => {
  const schema = {
    type: "object",
    properties: {
      region: { type: "string", "x-mcp-header": "Region" },
      verbose: { type: "boolean", "x-mcp-header": "Verbose" },
      empty_val: { type: "string", "x-mcp-header": "EmptyVal" },
      non_ascii_val: { type: "string", "x-mcp-header": "NonAscii" },
    },
  };

  it("mirrors present primitives and omits nulls", () => {
    const checked = toolHeaderBindings(schema);
    expect(checked.kind).toBe("valid");
    if (checked.kind !== "valid") return;
    expect(
      toolParamHeaders(checked.bindings, {
        region: "us-west1",
        verbose: null,
        empty_val: "",
        non_ascii_val: "Hello, 世界",
      }),
    ).toEqual({
      "Mcp-Param-Region": "us-west1",
      "Mcp-Param-EmptyVal": "",
      "Mcp-Param-NonAscii": `=?base64?${Buffer.from("Hello, 世界", "utf8").toString("base64")}?=`,
    });
  });
});
