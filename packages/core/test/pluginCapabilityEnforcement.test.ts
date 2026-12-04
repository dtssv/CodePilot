import { describe, expect, it } from "vitest";

import { PermissionEngine } from "../src/permissions/permissionEngine.js";
import { mergePluginConfig } from "../src/plugins/discover.js";
import { loadPluginRuntimes } from "../src/plugins/runtime.js";
import { CodepilotConfigSchema } from "../src/config/config.js";
import type { Plugin, PluginManifest } from "../src/plugins/types.js";
import type { ToolDef } from "../src/tools/types.js";

function makeManifest(overrides: Partial<PluginManifest>): PluginManifest {
  return {
    name: "p",
    version: "0.0.1",
    description: "test",
    ...overrides,
  } as PluginManifest;
}

function fakePlugin(name: string, overrides: Partial<PluginManifest> = {}): Plugin {
  return {
    manifest: makeManifest({ name, ...overrides }),
    path: `/tmp/${name}`,
    source: "project",
    paths: {
      skills: `/tmp/${name}/skills`,
      agents: `/tmp/${name}/agents`,
      commands: `/tmp/${name}/commands`,
    },
  };
}

describe("plugin capability enforcement — strict mode", () => {
  it("legacy default keeps undeclared hooks when strict is off", () => {
    const plugins = new Map<string, Plugin>([
      ["p", fakePlugin("p", { hooks: { PreToolUse: [{ a: 1 }] } })],
    ]);
    const merged = mergePluginConfig({}, plugins, () => {}, undefined, false);
    expect((merged.hooks as Record<string, unknown[]>).PreToolUse).toHaveLength(1);
  });

  it("strict mode refuses undeclared hooks even without a permissions field", () => {
    const plugins = new Map<string, Plugin>([
      ["p", fakePlugin("p", { hooks: { PreToolUse: [{ a: 1 }] } })],
    ]);
    const warnings: string[] = [];
    const merged = mergePluginConfig({}, plugins, (m) => warnings.push(m), undefined, true);
    expect(merged.hooks).toBeUndefined();
    expect(warnings.join("\n")).toMatch(/did not declare the "hooks" permission/);
  });

  it("strict mode refuses undeclared mcp servers", () => {
    const plugins = new Map<string, Plugin>([
      ["p", fakePlugin("p", { mcpServers: { srv: { command: "x" } } })],
    ]);
    const warnings: string[] = [];
    const merged = mergePluginConfig({}, plugins, (m) => warnings.push(m), undefined, true);
    expect(merged.mcpServers).toBeUndefined();
    expect(warnings.join("\n")).toMatch(/"mcp" permission/);
  });

  it("strict mode still allows fully declared capabilities", () => {
    const plugins = new Map<string, Plugin>([
      ["p", fakePlugin("p", {
        permissions: ["hooks", "mcp"],
        hooks: { PreToolUse: [{ a: 1 }] },
        mcpServers: { srv: { command: "x" } },
      })],
    ]);
    const merged = mergePluginConfig({}, plugins, () => {}, undefined, true);
    expect((merged.hooks as Record<string, unknown[]>).PreToolUse).toHaveLength(1);
    expect(merged.mcpServers).toBeDefined();
  });

  it("loadPluginRuntimes honours strict mode for undeclared runtime modules", async () => {
    const plugins = new Map<string, Plugin>([
      ["p", fakePlugin("p", { runtime: { module: "r.mjs", name: "rt" } })],
    ]);
    // strict off: the module is attempted (fails only because the file is absent)
    const legacy = await loadPluginRuntimes(plugins, undefined, undefined, false);
    expect(legacy.errors.get("p")).toMatch(/runtime module not found/);
    // strict on: refused BEFORE the import attempt — no module path error
    const strict = await loadPluginRuntimes(plugins, undefined, undefined, true);
    expect(strict.errors.get("p")).toMatch(/did not declare the "runtime" permission/);
  });

  it("config schema accepts pluginStrictPermissions", () => {
    const parsed = CodepilotConfigSchema.safeParse({ pluginStrictPermissions: true });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.pluginStrictPermissions).toBe(true);
  });
});

describe("plugin permission attribution", () => {
  const pluginTool: ToolDef = {
    name: "deploy_dashboard",
    description: "deploy",
    permission: "write",
    inputSchema: { type: "object", properties: {} },
    source: "plugin",
    pluginMeta: { pluginName: "acme-deploy" },
    handler: async () => ({}),
  } as unknown as ToolDef;

  it("buildRequest carries the plugin name as structured attribution", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const req = e.buildRequest("perm_1", pluginTool, {});
    expect(req.pluginName).toBe("acme-deploy");
  });

  it("buildRequest prefixes the reason with the plugin origin", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const req = e.buildRequest("perm_1", pluginTool, {});
    expect(req.reason).toMatch(/^\[plugin "acme-deploy"\]/);
  });

  it("builtin tools carry no plugin attribution", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const builtin = { ...pluginTool, pluginMeta: undefined, source: "builtin" } as ToolDef;
    const req = e.buildRequest("perm_1", builtin, {});
    expect(req.pluginName).toBeUndefined();
    expect(req.reason).not.toMatch(/\[plugin/);
  });
});
