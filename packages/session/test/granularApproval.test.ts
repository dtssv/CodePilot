import { describe, expect, it } from "vitest";
import { z } from "zod";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { PermissionRulesSchema } from "@codepilot/config/schema.js";
import type { ToolDef } from "@codepilot/kernel/types.js";

function tool(name: string, permission: ToolDef["permission"], source?: ToolDef["source"]): ToolDef {
  return {
    name,
    description: name,
    inputSchema: z.object({}).passthrough(),
    permission,
    ...(source ? { source } : {}),
    async execute() {
      return { content: "ok" };
    },
  };
}

function networkTool(): ToolDef {
  return {
    ...tool("web_fetch", "network"),
    networkTarget: (input: { url?: string }) => ({
      hosts: [new URL(input.url ?? "https://example.com").hostname],
      kind: "fetch" as const,
    }),
  };
}

describe("granular approval categories", () => {
  it("schema accepts category posture and rejects unknown categories", () => {
    expect(
      PermissionRulesSchema.parse({
        approval: {
          sandbox: false,
          rules: false,
          network: false,
          plugin: false,
          mcp: false,
        },
      }).approval,
    ).toEqual({
      sandbox: false,
      rules: false,
      network: false,
      plugin: false,
      mcp: false,
    });
    expect(() => PermissionRulesSchema.parse({ approval: { everything: false } })).toThrow();
  });

  it("sandbox:false rejects an escalation ask without weakening normal bash", () => {
    const engine = new PermissionEngine({
      permissionMode: "ask",
      permissions: { approval: { sandbox: false } },
    });
    const bash = tool("bash", "execute");
    const denied = engine.preflight(bash, {
      command: "touch x",
      escalate_sandbox: true,
    });
    expect(denied).not.toBe("ask");
    if (denied === "ask") throw new Error("unexpected ask");
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain("sandbox approval prompts are disabled");

    expect(engine.preflight(bash, { command: "touch x" })).toBe("ask");
  });

  it("rules:false rejects only asks caused by explicit ask rules", () => {
    const engine = new PermissionEngine({
      permissionMode: "ask",
      permissions: {
        ask: ["bash(touch secret)"],
        approval: { rules: false },
      },
    });
    const bash = tool("bash", "execute");
    const denied = engine.preflight(bash, { command: "touch secret" });
    expect(denied).not.toBe("ask");
    if (denied === "ask") throw new Error("unexpected ask");
    expect(denied.decision).toBe("deny");
    expect(engine.preflight(bash, { command: "touch other" })).toBe("ask");
  });

  it("network:false rejects domain approval prompts", () => {
    const engine = new PermissionEngine({
      permissionMode: "ask",
      permissions: { approval: { network: false } },
    });
    const denied = engine.preflight(networkTool(), {
      url: "https://unreviewed.example/",
    });
    expect(denied).not.toBe("ask");
    if (denied === "ask") throw new Error("unexpected ask");
    expect(denied.decision).toBe("deny");
  });

  it("plugin and mcp categories gate their contributed tools independently", () => {
    const engine = new PermissionEngine({
      permissionMode: "ask",
      permissions: { approval: { plugin: false, mcp: false } },
    });
    for (const source of ["plugin", "mcp"] as const) {
      const denied = engine.preflight(tool(`${source}_write`, "write", source), {});
      expect(denied).not.toBe("ask");
      if (denied === "ask") throw new Error("unexpected ask");
      expect(denied.decision).toBe("deny");
    }
    expect(engine.preflight(tool("write_file", "write"), {})).toBe("ask");
  });

  it("category denial never overrides an explicit allow", () => {
    const engine = new PermissionEngine({
      permissionMode: "ask",
      permissions: {
        allow: ["plugin_write"],
        approval: { plugin: false },
      },
    });
    const allowed = engine.preflight(tool("plugin_write", "write", "plugin"), {});
    expect(allowed).not.toBe("ask");
    if (allowed === "ask") throw new Error("unexpected ask");
    expect(allowed.decision).toBe("allow");
  });
});
