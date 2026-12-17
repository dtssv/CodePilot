import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildProviderToolDefs, decideLazyMcp, listAdvertisedToolNames } from "@codepilot/agentloop/toolSelection.js";
import { makeMcpMetaTool, makeToolCatalogTool } from "@codepilot/tools/mcp_tool.js";
import { ARTIFACT_THRESHOLD } from "@codepilot/toolkernel/spill.js";
import { ToolRegistry, type ToolDef, type ToolContext } from "@codepilot/toolkernel/types.js";

function builtin(name: string): ToolDef {
  return {
    name,
    description: `builtin ${name}`,
    inputSchema: z.object({}),
    permission: "read",
    async execute() {
      return { content: "ok" };
    },
  };
}

function mcpTool(name: string, server = "feishu"): ToolDef {
  let called: Record<string, unknown> | null = null;
  const tool: ToolDef & { lastArgs?: () => Record<string, unknown> | null } = {
    name,
    description: `[mcp:${server}] does ${name}`,
    inputSchema: z.object({ q: z.string().optional() }),
    permission: "network",
    source: "mcp",
    mcpMeta: { server, toolName: name.replace(`mcp__${server}__`, ""), jsonSchema: { type: "object" } },
    async execute(input) {
      called = input as Record<string, unknown>;
      return { content: `invoked ${name}` };
    },
    lastArgs: () => called,
  };
  return tool;
}

function pluginTool(name: string): ToolDef & { lastArgs?: () => Record<string, unknown> | null } {
  let called: Record<string, unknown> | null = null;
  return {
    name,
    description: `plugin tool ${name}`,
    inputSchema: z.object({ q: z.string().optional() }),
    permission: "execute",
    source: "plugin",
    async execute(input) {
      called = input as Record<string, unknown>;
      return { content: `ran ${name}` };
    },
    lastArgs: () => called,
  };
}

describe("lazy MCP tool discovery", () => {
  it("decideLazyMcp honours mode and threshold", () => {
    // No MCP tools → never lazy, regardless of mode.
    expect(decideLazyMcp(0, "lazy", 8)).toBe(false);
    // Explicit lazy / eager override the count.
    expect(decideLazyMcp(1, "lazy", 8)).toBe(true);
    expect(decideLazyMcp(100, "eager", 8)).toBe(false);
    // auto (default) switches at the threshold.
    expect(decideLazyMcp(8, "auto", 8)).toBe(false);
    expect(decideLazyMcp(9, "auto", 8)).toBe(true);
    expect(decideLazyMcp(3, undefined, undefined)).toBe(true); // default threshold 2
    expect(decideLazyMcp(2, undefined, undefined)).toBe(false);
    expect(decideLazyMcp(1, undefined, undefined)).toBe(false);
  });

  it("hides individual MCP tools from the provider list when lazy", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("bash"));
    reg.register(mcpTool("mcp__feishu__a"));
    reg.register(mcpTool("mcp__feishu__b"));

    const eager = buildProviderToolDefs(reg, "agent", { lazyMcp: false }).map((t) => t.name);
    expect(eager).toContain("mcp__feishu__a");
    expect(eager).toContain("mcp__feishu__b");

    const lazy = buildProviderToolDefs(reg, "agent", { lazyMcp: true }).map((t) => t.name);
    expect(lazy).toContain("bash");
    expect(lazy).not.toContain("mcp__feishu__a");
    expect(lazy).not.toContain("mcp__feishu__b");
  });

  it("listAdvertisedToolNames mirrors the provider tool set under lazy/eager MCP", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("bash"));
    reg.register(builtin("mcp")); // the meta-tool (non-mcp source)
    reg.register(mcpTool("mcp__feishu__a"));
    reg.register(mcpTool("mcp__feishu__b"));

    // Eager: advertisement lists the individual MCP tools, not relying on meta.
    const eager = listAdvertisedToolNames(reg, "agent", { lazyMcp: false });
    expect(eager).toContain("mcp__feishu__a");
    expect(eager).toContain("mcp__feishu__b");
    expect(eager).toEqual(
      buildProviderToolDefs(reg, "agent", { lazyMcp: false }).map((t) => t.name),
    );

    // Lazy: advertisement keeps the `mcp` meta-tool and drops the individuals.
    const lazy = listAdvertisedToolNames(reg, "agent", { lazyMcp: true });
    expect(lazy).toContain("mcp");
    expect(lazy).not.toContain("mcp__feishu__a");
    expect(lazy).not.toContain("mcp__feishu__b");
    expect(lazy).toEqual(
      buildProviderToolDefs(reg, "agent", { lazyMcp: true }).map((t) => t.name),
    );
  });

  it("listAdvertisedToolNames drops tools downgraded by toolExposure", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("bash"));
    reg.register(builtin("code_mode"));
    const toolExposure = [{ models: ["weak-*"], drop: ["code_mode"] }];

    // A matching model drops code_mode from the advertisement.
    const dropped = listAdvertisedToolNames(reg, "agent", {
      model: "weak-1",
      toolExposure,
    });
    expect(dropped).toContain("bash");
    expect(dropped).not.toContain("code_mode");

    // A non-matching model keeps it.
    const kept = listAdvertisedToolNames(reg, "agent", {
      model: "strong-1",
      toolExposure,
    });
    expect(kept).toContain("code_mode");
  });

  it("listAdvertisedToolNames hides plugin tools under lazyPlugin, keeps the catalog", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("bash"));
    reg.register(builtin("tool_catalog")); // the meta-tool (non-plugin source)
    reg.register(pluginTool("plugin_a"));
    reg.register(pluginTool("plugin_b"));

    // Eager: plugin tools advertised directly.
    const eager = listAdvertisedToolNames(reg, "agent", { lazyPlugin: false });
    expect(eager).toContain("plugin_a");
    expect(eager).toContain("plugin_b");
    expect(eager).toEqual(
      buildProviderToolDefs(reg, "agent", { lazyPlugin: false }).map((t) => t.name),
    );

    // Lazy: individual plugin tools dropped, tool_catalog kept.
    const lazy = listAdvertisedToolNames(reg, "agent", { lazyPlugin: true });
    expect(lazy).toContain("bash");
    expect(lazy).toContain("tool_catalog");
    expect(lazy).not.toContain("plugin_a");
    expect(lazy).not.toContain("plugin_b");
    expect(lazy).toEqual(
      buildProviderToolDefs(reg, "agent", { lazyPlugin: true }).map((t) => t.name),
    );
  });

  it("tool_catalog meta-tool lists, describes, calls, and batches plugin tools", async () => {
    const reg = new ToolRegistry();
    const a = pluginTool("plugin_search");
    const b = pluginTool("plugin_fetch");
    reg.register(builtin("bash"));
    reg.register(a);
    reg.register(b);
    const catalog = makeToolCatalogTool(() => reg, (t) => t.source === "plugin");

    const list = await catalog.execute({ action: "list" } as never, { cwd: "/" } as never);
    expect(list.content).toContain("plugin_search");
    expect(list.content).toContain("plugin_fetch");
    expect(list.content).not.toContain("bash"); // only plugin tools listed

    const desc = await catalog.execute(
      { action: "describe", name: "plugin_search" } as never,
      { cwd: "/" } as never,
    );
    expect(desc.content).toContain("Input schema");

    const call = await catalog.execute(
      { action: "call", name: "plugin_search", args: { q: "hi" } } as never,
      { cwd: "/" } as never,
    );
    expect(call.content).toContain("ran plugin_search");
    expect(a.lastArgs?.()).toEqual({ q: "hi" });

    const batch = await catalog.execute(
      {
        action: "batch",
        calls: [
          { name: "plugin_search", args: { q: "x" } },
          { name: "plugin_fetch", args: {} },
        ],
      } as never,
      { cwd: "/" } as never,
    );
    expect(batch.content).toContain("ran plugin_search");
    expect(batch.content).toContain("ran plugin_fetch");
    expect(batch.isError).toBeFalsy();
  });

  it("tool_catalog errors clearly on unknown tool / missing name", async () => {
    const reg = new ToolRegistry();
    reg.register(pluginTool("plugin_x"));
    const catalog = makeToolCatalogTool(() => reg, (t) => t.source === "plugin");

    const noName = await catalog.execute({ action: "describe" } as never, { cwd: "/" } as never);
    expect(noName.isError).toBe(true);
    expect(noName.content).toMatch(/requires `name`/);

    const unknown = await catalog.execute(
      { action: "call", name: "nope" } as never,
      { cwd: "/" } as never,
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toMatch(/Unknown tool/);
  });

  it("mcp meta-tool lists, describes, and calls MCP tools", async () => {
    const reg = new ToolRegistry();
    const a = mcpTool("mcp__feishu__search");
    reg.register(builtin("bash"));
    reg.register(a);
    const meta = makeMcpMetaTool(() => reg);

    const list = await meta.execute({ action: "list" } as never, { cwd: "/" } as never);
    expect(list.content).toContain("mcp__feishu__search");
    expect(list.content).not.toContain("bash"); // only MCP tools listed

    const desc = await meta.execute({ action: "describe", name: "mcp__feishu__search" } as never, { cwd: "/" } as never);
    expect(desc.content).toContain("Input schema");

    const call = await meta.execute(
      { action: "call", name: "mcp__feishu__search", args: { q: "hi" } } as never,
      { cwd: "/" } as never,
    );
    expect(call.content).toContain("invoked mcp__feishu__search");
  });

  it("mcp meta-tool errors clearly on unknown tool / missing name", async () => {
    const reg = new ToolRegistry();
    reg.register(mcpTool("mcp__feishu__x"));
    const meta = makeMcpMetaTool(() => reg);

    const noName = await meta.execute({ action: "describe" } as never, { cwd: "/" } as never);
    expect(noName.isError).toBe(true);

    const unknown = await meta.execute({ action: "call", name: "nope" } as never, { cwd: "/" } as never);
    expect(unknown.isError).toBe(true);
  });

  it("mcp list filters by query and ranks name matches first", async () => {
    const reg = new ToolRegistry();
    reg.register(mcpTool("mcp__feishu__message_create")); // name contains "message"
    reg.register(mcpTool("mcp__feishu__chat_list"));
    reg.register(mcpTool("mcp__feishu__bitable_record")); // desc mentions nothing matching
    const meta = makeMcpMetaTool(() => reg);

    const all = await meta.execute({ action: "list" } as never, { cwd: "/" } as never);
    expect(all.content).toContain("Available MCP tools (3)");

    const filtered = await meta.execute({ action: "list", query: "message" } as never, { cwd: "/" } as never);
    expect(filtered.content).toContain("mcp__feishu__message_create");
    expect(filtered.content).not.toContain("mcp__feishu__chat_list");
    expect(filtered.content).toContain('matching "message"');

    const none = await meta.execute({ action: "list", query: "zzzznomatch" } as never, { cwd: "/" } as never);
    expect(none.content).toContain("No MCP tools match");
  });

  it("mcp list truncates to a char budget with an overflow hint", async () => {
    const reg = new ToolRegistry();
    // 200 tools with long descriptions → well over the 4000-char budget.
    for (let i = 0; i < 200; i++) {
      const t = mcpTool(`mcp__feishu__tool_${i}`);
      t.description = `[mcp:feishu] ${"x".repeat(80)} tool number ${i}`;
      reg.register(t);
    }
    const meta = makeMcpMetaTool(() => reg);
    const list = await meta.execute({ action: "list" } as never, { cwd: "/" } as never);
    expect(list.content.length).toBeLessThan(5000); // bounded, not all 200
    expect(list.content).toContain("more — narrow with");
  });

  it("mcp batch invokes multiple tools in parallel in one step", async () => {
    const reg = new ToolRegistry();
    reg.register(mcpTool("mcp__feishu__a"));
    reg.register(mcpTool("mcp__feishu__b"));
    const meta = makeMcpMetaTool(() => reg);

    const r = await meta.execute(
      {
        action: "batch",
        calls: [
          { name: "mcp__feishu__a", args: { q: "1" } },
          { name: "mcp__feishu__b", args: { q: "2" } },
          { name: "mcp__feishu__missing" },
        ],
      } as never,
      { cwd: "/", artifact: async () => "art_unused" } as never,
    );
    expect(r.content).toContain("invoked mcp__feishu__a");
    expect(r.content).toContain("invoked mcp__feishu__b");
    expect(r.content).toContain("unknown MCP tool: mcp__feishu__missing");
    expect(r.isError).toBe(true); // one call failed
  });

  it("mcp batch spills oversized aggregated output to an artifact", async () => {
    const reg = new ToolRegistry();
    const big = "X".repeat(ARTIFACT_THRESHOLD);
    reg.register({
      name: "mcp__feishu__big",
      description: "[mcp:feishu] big",
      inputSchema: z.object({}),
      permission: "network",
      source: "mcp",
      mcpMeta: { server: "feishu", toolName: "big", jsonSchema: { type: "object" } },
      async execute() {
        return { content: big };
      },
    });
    const meta = makeMcpMetaTool(() => reg);
    const store = new Map<string, string>();
    const ctx = {
      cwd: "/",
      async artifact(blob: string | Uint8Array) {
        const ref = "art_mcp_batch";
        store.set(ref, String(blob));
        return ref;
      },
      async readArtifact() {
        return "";
      },
    } as unknown as ToolContext;

    const r = await meta.execute(
      { action: "batch", calls: [{ name: "mcp__feishu__big" }] } as never,
      ctx,
    );
    expect(r.artifactRef).toBe("art_mcp_batch");
    expect(r.content).toContain("chars omitted");
    expect(store.get("art_mcp_batch")).toContain(big);
  });
});
