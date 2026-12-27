import { describe, expect, it } from "vitest";
import { questionSourceCopy } from "../src/questionCopy.js";

describe("question source copy", () => {
  it("names the MCP server that requested input", () => {
    expect(questionSourceCopy({ kind: "mcp", server: "notes" })).toBe('MCP server "notes" is asking');
  });

  it("keeps CodePilot's own questions distinct from MCP elicitation", () => {
    expect(questionSourceCopy()).toBe("The agent is asking");
  });
});
