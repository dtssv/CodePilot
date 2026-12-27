import { describe, expect, it } from "vitest";
import { validatePluginToolDef } from "../src/toolDefValidation.js";
import { registerPluginTool } from "../src/sessionBind.js";
import type { PluginToolDef } from "@codepilot/kernel/runtimeContract.js";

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
      expect(problems.some((p) => (p.severity === "error" && p.message.includes("wire constraint")) || p.message.includes("missing a name"))).toBe(true);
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

  it("accepts a well-formed path permission domain", () => {
    const problems = validatePluginToolDef(
      {
        ...VALID,
        permissionDomain: {
          kind: "path",
          inputField: "target_path",
          streamingPrecheck: true,
        },
      },
      "p",
    );
    expect(problems).toEqual([]);
  });

  it("rejects malformed permission-domain declarations", () => {
    for (const domain of [
      { kind: "root" },
      { kind: "path" },
      { kind: "path", inputField: "" },
      { kind: "path", inputField: "path", streamingPrecheck: false },
    ]) {
      const problems = validatePluginToolDef({ ...VALID, permissionDomain: domain as never }, "p");
      expect(problems.some((p) => p.severity === "error" && p.message.includes("permissionDomain"))).toBe(true);
    }
  });
});

describe("registerPluginTool validation wiring", () => {
  function host() {
    const registered: string[] = [];
    const entries: Array<Record<string, unknown>> = [];
    return {
      host: {
        toolRegistry: {
          get: () => undefined,
          register: (entry: { name: string }) => {
            registered.push(entry.name);
            entries.push(entry as unknown as Record<string, unknown>);
          },
        },
      } as never,
      registered,
      entries,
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

  it("stamps deferred exposure and a fail-safe content domain when omitted", () => {
    const { host: h, entries } = host();
    registerPluginTool(h, VALID, { pluginName: "p" });
    expect(entries[0]).toMatchObject({
      exposure: "deferred",
      permissionDomain: { kind: "content" },
    });
  });

  it("preserves a valid plugin-declared permission domain without trusting exposure upward", () => {
    const { host: h, entries } = host();
    registerPluginTool(
      h,
      {
        ...VALID,
        permissionDomain: { kind: "path", inputField: "target_path" },
      },
      { pluginName: "p" },
    );
    expect(entries[0]).toMatchObject({
      exposure: "deferred",
      permissionDomain: { kind: "path", inputField: "target_path" },
    });
  });
});
