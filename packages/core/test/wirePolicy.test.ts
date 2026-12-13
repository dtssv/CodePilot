import { describe, expect, it } from "vitest";
import type { ToolDef } from "@codepilot/toolkernel/types.js";
import { filterDirectWireTools } from "@codepilot/toolkernel/wirePolicy.js";

function tool(name: string, exposure?: ToolDef["exposure"], source?: ToolDef["source"]): ToolDef {
  return {
    name,
    description: name,
    inputSchema: { safeParse: () => ({ success: true }) },
    execute: async () => ({ content: "" }),
    ...(exposure ? { exposure } : {}),
    ...(source ? { source } : {}),
  } as unknown as ToolDef;
}

describe("filterDirectWireTools", () => {
  it("keeps direct exposures in order and drops deferred/plugin tools", () => {
    const tools = [
      tool("a", "direct"),
      tool("b"),
      tool("c", "directModelOnly"),
      tool("d", "deferred"),
      tool("e", "direct", "plugin"),
    ];
    expect(filterDirectWireTools(tools).map((t) => t.name)).toEqual(["a", "c"]);
  });
});
