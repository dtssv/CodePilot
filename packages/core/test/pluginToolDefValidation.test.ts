import { describe, expect, it } from "vitest";
import { validatePluginToolDef } from "@codepilot/plugins/toolDefValidation.js";
import { registerPluginTool } from "@codepilot/plugins/sessionBind.js";
import type { PluginToolDef } from "@codepilot/agentkernel/runtimeContract.js";

const VALID: PluginToolDef = {
  name: "myplugin_fetch",
  description: "fetch a thing",
  parameters: { type: "object", properties: {} },
  execute: async () => ({ content: "ok" }),
};

describe("validatePluginToolDef", () => {
  it("accepts a well-formed definition with zero problems", () => {
    expect(validatePluginToolDef(VALID, "myplugin")).toEqual([]);
  });

  it("rejects names violating the provider wire constraint", () => {
    for (const bad of ["has space", "unicode_工具", "x".repeat(65), "dot.name", ""]) {
      const problems = validatePluginToolDef({ ...VALID, name: bad }, "p");
      expect(
        problems.some((p) => (p.severity === "error" && p.message.includes("wire constraint")) || p.message.includes("missing a name")),
      ).toBe(true);
    }
  });

  it("accepts the full wire alphabet including hyphen and underscore", () => {
    expect(validatePluginToolDef({ ...VALID, name: "Abc-XYZ_019" }, "p")).toEqual([]);
    expect(validatePluginToolDef({ ...VALID, name: "x".repeat(64) }, "p")).toEqual([]);
  });

  it("warns on missing description without blocking", () => {
    const problems = validatePluginToolDef({ ...VALID, description: "" }, "p");
    expect(problems).toHaveLength(1);
    expect(problems[0].severity).toBe("warning");
    expect(problems[0].message).toContain("no description");
  });

  it("rejects non-object parameters schema", () => {
    const problems = validatePluginToolDef({ ...VALID, parameters: "nope" as never }, "p");
    expect(problems.some((p) => p.severity === "error" && p.message.includes("non-object"))).toBe(true);
  });

  it("warns on non-object top-level schema type", () => {
    const problems = validatePluginToolDef({ ...VALID, parameters: { type: "array" } }, "p");
    expect(problems.some((p) => p.severity === "warning" && p.message.includes('type "array"'))).toBe(true);
  });

  it("rejects unknown permission tiers", () => {
    const problems = validatePluginToolDef({ ...VALID, permission: "root" as never }, "p");
    expect(problems.some((p) => p.severity === "error" && p.message.includes("permission tier"))).toBe(true);
  });

  it("rejects a missing execute function", () => {
    const problems = validatePluginToolDef({ ...VALID, execute: undefined as never }, "p");
    expect(problems.some((p) => p.severity === "error" && p.message.includes("execute"))).toBe(true);
  });
});

describe("registerPluginTool validation wiring", () => {
  function host() {
    const registered: string[] = [];
    return {
      host: {
        toolRegistry: {
          get: () => undefined,
          register: (entry: { name: string }) => { registered.push(entry.name); },
        },
      } as never,
      registered,
    };
  }

  it("refuses a wire-invalid tool name instead of registering a future API failure", () => {
    const { host: h, registered } = host();
    registerPluginTool(h, { ...VALID, name: "bad name" }, { pluginName: "evil" });
    expect(registered).toEqual([]);
  });

  it("registers a valid tool despite a missing-description warning", () => {
    const { host: h, registered } = host();
    registerPluginTool(h, { ...VALID, description: "" }, { pluginName: "p" });
    expect(registered).toEqual(["myplugin_fetch"]);
  });

  it("registers a fully valid tool", () => {
    const { host: h, registered } = host();
    registerPluginTool(h, VALID, { pluginName: "p" });
    expect(registered).toEqual(["myplugin_fetch"]);
  });
});
