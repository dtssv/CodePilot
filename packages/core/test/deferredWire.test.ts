import { describe, expect, it, beforeEach } from "vitest";
import { z } from "zod";
import {
  buildProviderToolDefs,
  listAdvertisedToolNames,
  rememberAdvertisedToolNames} from "@codepilot/agentloop/toolSelection.js";
import { makeCodeModeTool } from "@codepilot/subagent/code_mode.js";
import {
  isCodeModeCallableTool,
  isDeferredWireTool,
  isDirectWireTool,
  isSearchActivatableTool,
  resolveDeferredWire,
  toolExposure,
} from "@codepilot/toolkernel/wirePolicy.js";
import { clearProviderToolDefMemo } from "@codepilot/toolkernel/schemaCache.js";
import { ToolRegistry, type ToolDef, type ToolContext } from "@codepilot/toolkernel/types.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { readFileTool } from "@codepilot/tools/read_file.js";
import { writeFileTool } from "@codepilot/tools/write_file.js";
import { editFileTool } from "@codepilot/tools/edit_file.js";
import { applyPatchTool } from "@codepilot/tools/apply_patch.js";
import { readArtifactTool } from "@codepilot/tools/read_artifact.js";
import { bashTool } from "@codepilot/tools/bash.js";
import { bashOutputTool } from "@codepilot/tools/bash_output.js";
import { bashKillTool } from "@codepilot/tools/bash_kill.js";
import { writeStdinTool } from "@codepilot/tools/write_stdin.js";
import { grepTool } from "@codepilot/tools/grep.js";
import { globTool } from "@codepilot/tools/glob.js";
import { taskTool } from "@codepilot/subagent/task.js";
import { askUserQuestionTool } from "@codepilot/tools/ask_user.js";
import { planTool } from "@codepilot/tools/plan.js";
import { goalTool } from "@codepilot/subagent/goalTool.js";
import { makeCodeModeTool as makeCm } from "@codepilot/subagent/code_mode.js";
import { makeMcpMetaTool } from "@codepilot/tools/mcp_tool.js";
import { webFetchTool } from "@codepilot/tools/web_fetch.js";
import { lsTool } from "@codepilot/tools/ls.js";
import { diagnosticsTool } from "@codepilot/tools/diagnostics.js";
import { realpathSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function realTmpdir(): string {
  return realpathSync(tmpdir());
}

function builtin(
  name: string,
  permission: ToolDef["permission"] = "read",
  exposure?: ToolDef["exposure"],
): ToolDef {
  return {
    name,
    ...(exposure ? { exposure } : {}),
    description: `builtin ${name}`,
    inputSchema: z.object({}).passthrough(),
    permission,
    async execute() {
      return { content: `ran ${name}` };
    },
  };
}

function mcpTool(name: string, exposure?: "direct"): ToolDef {
  return {
    name,
    ...(exposure ? { exposure } : {}),
    description: `[mcp:srv] ${name}`,
    inputSchema: z.object({ q: z.string().optional() }),
    permission: "network",
    source: "mcp",
    mcpMeta: {
      server: "srv",
      toolName: name,
      jsonSchema: { type: "object", properties: { q: { type: "string" } } },
    },
    async execute(input) {
      return { content: `mcp:${name}:${JSON.stringify(input ?? {})}` };
    },
  };
}

function makeCtx(cwd: string, extra?: Partial<ToolContext>): ToolContext {
  return {
    cwd,
    signal: undefined,
    sandbox: resolveSandbox(
      { mode: "workspace-write", fallback: "allow-unsandboxed" },
      cwd,
    ),
    async artifact() {
      return "art_x";
    },
    async readArtifact() {
      return "";
    },
    agentMode: "agent",
    ...extra,
  } as ToolContext;
}

beforeEach(() => {
  clearProviderToolDefMemo();
});

describe("exposure self-declaration", () => {
  it("the direct builtins pin exactly the intended wire set", () => {
    const direct = [
      readFileTool,
      writeFileTool,
      editFileTool,
      applyPatchTool,
      readArtifactTool,
      bashTool,
      bashOutputTool,
      bashKillTool,
      writeStdinTool,
      grepTool,
      globTool,
      taskTool,
      askUserQuestionTool,
      planTool,
      goalTool,
    ];
    for (const t of direct) {
      expect(t.exposure, `${t.name} declares direct`).toBe("direct");
      expect(isDirectWireTool(t as ToolDef)).toBe(true);
    }
    const names = direct.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "apply_patch",
        "ask_user_question",
        "bash",
        "bash_kill",
        "bash_output",
        "edit_file",
        "glob",
        "goal",
        "grep",
        "plan",
        "read_artifact",
        "read_file",
        "task",
        "write_file",
        "write_stdin",
      ].sort(),
    );
  });

  it("code_mode and the mcp meta-tool declare direct exposure", () => {
    const cm = makeCm();
    expect(cm.exposure).toBe("direct");
    const meta = makeMcpMetaTool({});
    expect(meta.exposure).toBe("direct");
  });

  it("deferred builtins declare nothing and stay off the wire", () => {
    for (const t of [webFetchTool, diagnosticsTool]) {
      expect(t.exposure ?? "deferred").toBe("deferred");
      expect(isDirectWireTool(t as ToolDef)).toBe(false);
    }
  });

  it("exposure dimensions separate direct, search, code-mode dispatch, and hidden", () => {
    expect(isDirectWireTool(builtin("d", "read", "direct"))).toBe(true);
    expect(isDirectWireTool(builtin("dm", "read", "directModelOnly"))).toBe(true);
    expect(isDeferredWireTool(builtin("s", "read", "deferredModelOnly"))).toBe(true);
    expect(isCodeModeCallableTool(builtin("c", "read", "codeModeOnly"))).toBe(true);
    expect(isDeferredWireTool(builtin("c", "read", "codeModeOnly"))).toBe(false);
    expect(isCodeModeCallableTool(builtin("h", "read", "hidden"))).toBe(false);
    expect(isDirectWireTool(builtin("h", "read", "hidden"))).toBe(false);
  });

  it("evaluator: absent → deferred; plugin floor overrides declaration; mcp honored", () => {
    expect(toolExposure(builtin("x"))).toBe("deferred");
    expect(toolExposure(builtin("x", "read", "direct"))).toBe("direct");
    const plugin = { ...builtin("p", "read", "direct"), source: "plugin" as const };
    expect(toolExposure(plugin)).toBe("deferred");
    expect(isDirectWireTool(plugin)).toBe(false);
    expect(isDirectWireTool(mcpTool("mcp__srv__doc", "direct"))).toBe(true);
    expect(isDirectWireTool(mcpTool("mcp__srv__doc"))).toBe(false);
  });

  it("search activation accepts deferred non-plugin tools only", () => {
    expect(isSearchActivatableTool(builtin("x"))).toBe(true);
    expect(isSearchActivatableTool(builtin("x", "read", "deferredModelOnly"))).toBe(true);
    expect(isSearchActivatableTool(builtin("x", "read", "codeModeOnly"))).toBe(false);
    expect(isSearchActivatableTool(builtin("x", "read", "hidden"))).toBe(false);
    expect(isSearchActivatableTool(mcpTool("mcp__srv__doc"))).toBe(true);
    const plugin = { ...builtin("p"), source: "plugin" as const };
    expect(isSearchActivatableTool(plugin)).toBe(false);
  });
});

describe("deferredWire policy", () => {
  it("resolveDeferredWire defaults on when code_mode enabled", () => {
    expect(resolveDeferredWire({})).toBe(true);
    expect(resolveDeferredWire({ codeMode: {} })).toBe(true);
    expect(resolveDeferredWire({ codeMode: { deferredWire: false } })).toBe(false);
    expect(resolveDeferredWire({ codeMode: { enabled: false } })).toBe(false);
  });

  it("with deferredWire, wire is self-declared only; MCP never sticky", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("bash", "execute", "direct"));
    reg.register(builtin("read_file", "read", "direct"));
    reg.register(builtin("code_mode", "execute", "direct"));
    reg.register(builtin("web_fetch"));
    reg.register(builtin("skill"));
    reg.register(mcpTool("mcp__srv__doc"));

    const names = listAdvertisedToolNames(reg, "agent", { deferredWire: true });
    expect(names).toContain("bash");
    expect(names).toContain("read_file");
    expect(names).toContain("code_mode");
    expect(names).not.toContain("web_fetch");
    expect(names).not.toContain("skill");
    expect(names).not.toContain("mcp__srv__doc");

    const advertised = new Set(["mcp__srv__doc", "web_fetch", "bash"]);
    const after = listAdvertisedToolNames(reg, "agent", {
      deferredWire: true,
      previouslyAdvertised: advertised,
    });
    expect(after).toContain("bash");
    expect(after).not.toContain("mcp__srv__doc");
    expect(after).not.toContain("web_fetch");
  });

  it("restricted modes keep deferred read tools on the wire because code_mode is denied", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("ls"));
    reg.register(builtin("web_fetch", "network"));
    reg.register(builtin("code_mode", "execute", "direct"));

    for (const mode of ["chat", "plan"] as const) {
      const names = listAdvertisedToolNames(reg, mode, { deferredWire: true });
      expect(names).toContain("ls");
      expect(names).toContain("web_fetch");
      expect(names).not.toContain("code_mode");
    }

    const agentNames = listAdvertisedToolNames(reg, "agent", { deferredWire: true });
    expect(agentNames).not.toContain("ls");
    expect(agentNames).not.toContain("web_fetch");
    expect(agentNames).toContain("code_mode");
  });

  it("direct-exposure MCP tools ride the wire under deferredWire", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("bash", "execute", "direct"));
    reg.register(builtin("code_mode", "execute", "direct"));
    reg.register(mcpTool("mcp__srv__doc", "direct"));
    reg.register(mcpTool("mcp__srv__other"));
    const names = listAdvertisedToolNames(reg, "agent", { deferredWire: true });
    expect(names).toContain("mcp__srv__doc");
    expect(names).not.toContain("mcp__srv__other");
  });

  it("discovery-activated deferred tools join the wire; plugins never do", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("bash", "execute", "direct"));
    reg.register(builtin("code_mode", "execute", "direct"));
    reg.register(builtin("web_fetch", "network"));
    reg.register(builtin("diagnostics"));
    reg.register(mcpTool("mcp__srv__doc"));
    reg.register({ ...builtin("plugin_custom"), source: "plugin" as const });

    const names = listAdvertisedToolNames(reg, "agent", {
      deferredWire: true,
      activatedToolNames: new Set(["web_fetch", "mcp__srv__doc", "plugin_custom"]),
    });
    expect(names).toContain("web_fetch");
    expect(names).toContain("mcp__srv__doc");
    expect(names).not.toContain("plugin_custom");
    expect(names).not.toContain("diagnostics");
  });

  it("model exposure policy still wins over discovery activation", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("code_mode", "execute", "direct"));
    reg.register(builtin("web_fetch", "network"));
    const names = listAdvertisedToolNames(reg, "agent", {
      deferredWire: true,
      activatedToolNames: new Set(["web_fetch"]),
      model: "gpt-test",
      toolExposure: [{ models: ["gpt-*"], drop: ["web_fetch"] }],
    });
    expect(names).not.toContain("web_fetch");
  });

  it("deferredWire falls back to the full table when code_mode is absent", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("bash", "execute", "direct"));
    reg.register(builtin("web_fetch", "network"));
    const names = listAdvertisedToolNames(reg, "agent", { deferredWire: true });
    expect(names).toContain("bash");
    expect(names).toContain("web_fetch");
  });

  it("dropping code_mode by model policy restores undiscovered tools to the wire", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("code_mode", "execute", "direct"));
    reg.register(builtin("web_fetch", "network"));
    const names = listAdvertisedToolNames(reg, "agent", {
      deferredWire: true,
      model: "gpt-test",
      toolExposure: [{ models: ["gpt-*"], drop: ["code_mode"] }],
    });
    expect(names).not.toContain("code_mode");
    expect(names).toContain("web_fetch");
  });

  it("deferredWire false keeps full agent table including MCP when not lazy", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("bash", "execute", "direct"));
    reg.register(builtin("web_fetch", "network"));
    reg.register(mcpTool("mcp__srv__doc"));
    const names = listAdvertisedToolNames(reg, "agent", {
      deferredWire: false,
      lazyMcp: false,
    });
    expect(names).toContain("web_fetch");
    expect(names).toContain("mcp__srv__doc");
  });

  it("a name colliding with a direct builtin does not lift mcp/plugin onto the wire", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("code_mode", "execute", "direct"));
    reg.register({
      ...mcpTool("bash"),
      name: "bash",
    });
    const names = listAdvertisedToolNames(reg, "agent", { deferredWire: true });
    expect(names).not.toContain("bash");
  });
});

describe("code_mode deferred tools.*", () => {
  it("tools.search lists MCP; tools.call invokes it", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "dw-"));
    const reg = new ToolRegistry();
    reg.register(mcpTool("mcp__srv__doc"));
    const cm = makeCodeModeTool(() => reg);
    const ctx = makeCtx(dir);

    const search = await cm.execute(
      { code: 'return await tools.search("doc");' },
      ctx,
    );
    expect(search.isError).toBeFalsy();
    expect(search.content).toMatch(/mcp__srv__doc/);

    const call = await cm.execute(
      { code: 'return await tools.call("mcp__srv__doc", { q: "hi" });' },
      ctx,
    );
    expect(call.isError).toBeFalsy();
    expect(call.content).toMatch(/mcp:mcp__srv__doc/);
    expect(call.content).toMatch(/"q":"hi"/);

    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it("tools.search activates positive-query matches for the next wire only", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "dw-"));
    const reg = new ToolRegistry();
    reg.register(mcpTool("mcp__srv__doc"));
    const cm = makeCodeModeTool(() => reg);
    reg.register(cm);
    const activationCalls: string[][] = [];
    const ctx = makeCtx(dir, {
      activateDiscoveredTools: async (names) => {
        activationCalls.push([...names]);
        return [...names];
      },
    });

    const search = await cm.execute(
      { code: 'return await tools.search("doc");' },
      ctx,
    );
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain("Activated for direct calls from the next model call");
    expect(search.content).toContain("mcp__srv__doc");
    expect(activationCalls).toEqual([["mcp__srv__doc"]]);

    const inventory = await cm.execute(
      { code: "return await tools.search();" },
      ctx,
    );
    expect(inventory.isError).toBeFalsy();
    expect(inventory.content).toContain("mcp__srv__doc");
    expect(inventory.content).not.toContain("Activated for direct calls");
    expect(activationCalls).toHaveLength(1);

    const wire = listAdvertisedToolNames(reg, "agent", {
      deferredWire: true,
      activatedToolNames: new Set(activationCalls[0]),
    });
    expect(wire).toContain("mcp__srv__doc");

    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it("tools.call refuses mode-forbidden deferred tools", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "dw-"));
    const reg = new ToolRegistry();
    reg.register(builtin("memory_write", "write"));
    const cm = makeCodeModeTool(() => reg);
    const ctx = makeCtx(dir, { agentMode: "chat" });

    const r = await cm.execute(
      { code: 'return await tools.call("memory_write", {});' },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not allowed in chat mode/);

    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it("tools.call uses callDeferredTool when provided (permission path)", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "dw-"));
    const reg = new ToolRegistry();
    reg.register(mcpTool("mcp__srv__doc"));
    const cm = makeCodeModeTool(() => reg);
    let seen = "";
    const ctx = makeCtx(dir, {
      callDeferredTool: async (name, args) => {
        seen = `${name}:${JSON.stringify(args)}`;
        return { content: `via-leaf:${seen}` };
      },
    });

    const r = await cm.execute(
      { code: 'return await tools.call("mcp__srv__doc", { q: "x" });' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe('via-leaf:mcp__srv__doc:{"q":"x"}');
    expect(seen).toContain("mcp__srv__doc");

    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it("buildProviderToolDefs under deferredWire omits deferred builtins", () => {
    const reg = new ToolRegistry();
    reg.register(builtin("bash", "execute", "direct"));
    reg.register(builtin("read_file", "read", "direct"));
    reg.register(builtin("code_mode", "execute", "direct"));
    reg.register(builtin("web_search"));
    reg.register(builtin("diagnostics"));
    const defs = buildProviderToolDefs(reg, "agent", { deferredWire: true });
    const names = defs.map((d) => d.name);
    expect(names.sort()).toEqual(["bash", "code_mode", "read_file"].sort());
    rememberAdvertisedToolNames(new Set(), names);
  });
});
