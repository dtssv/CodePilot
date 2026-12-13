import { describe, expect, it, beforeEach } from "vitest";
import { z } from "zod";
import { listAdvertisedToolNames } from "@codepilot/agentloop/toolSelection.js";
import {
  applyEditToolPolicy,
  applyModelToolPolicy,
  resolveEditTool,
  usesPatchEditing,
} from "@codepilot/toolkernel/modes.js";
import { clearProviderToolDefMemo } from "@codepilot/toolkernel/schemaCache.js";
import { ToolRegistry, type ToolDef } from "@codepilot/toolkernel/types.js";

// One edit primitive per model family: selection, advertisement, and overrides.

function builtin(
  name: string,
  permission: ToolDef["permission"] = "write",
  exposure?: "direct",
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

const names = (tools: readonly ToolDef[]) => tools.map((t) => t.name);
const EDIT_SET = [builtin("read_file", "read"), builtin("write_file"), builtin("edit_file"), builtin("apply_patch")];

beforeEach(() => {
  clearProviderToolDefMemo();
});

describe("usesPatchEditing", () => {
  it("GPT-5+ and codex models use apply_patch", () => {
    for (const id of ["gpt-5", "gpt-5.1", "gpt-5-mini", "openai/gpt-5.1-codex", "azure/gpt-5", "codex-mini-latest"]) {
      expect(usesPatchEditing(id), id).toBe(true);
    }
  });
  it("every other family uses edit_file", () => {
    for (const id of [
      "claude-sonnet-4-5",
      "anthropic/claude-opus-4",
      "gemini-2.5-pro",
      "glm-5.2",
      "qwen3-coder",
      "deepseek-v3",
      "gpt-4o",
      "gpt-4.1-mini",
      "chatgpt-4o-latest",
      "gpt-oss-120b",
      "MiniMax-M3",
    ]) {
      expect(usesPatchEditing(id), id).toBe(false);
    }
  });
});

describe("applyEditToolPolicy", () => {
  it("auto keeps exactly one edit primitive per model, and write_file always", () => {
    expect(names(applyEditToolPolicy(EDIT_SET, "claude-sonnet-4-5"))).toEqual(["read_file", "write_file", "edit_file"]);
    expect(names(applyEditToolPolicy(EDIT_SET, "gpt-5"))).toEqual(["read_file", "write_file", "apply_patch"]);
  });

  it("explicit preference overrides the family; both restores the old table", () => {
    expect(names(applyEditToolPolicy(EDIT_SET, "gpt-5", "edit_file"))).not.toContain("apply_patch");
    expect(names(applyEditToolPolicy(EDIT_SET, "claude-sonnet-4-5", "apply_patch"))).not.toContain("edit_file");
    expect(names(applyEditToolPolicy(EDIT_SET, "gpt-5", "both"))).toEqual(names(EDIT_SET));
    expect(resolveEditTool(undefined, "auto")).toBeNull();
    expect(resolveEditTool(undefined, "edit_file")).toBe("edit_file");
  });

  it("never removes the last editor when the chosen one is absent", () => {
    const noPatch = EDIT_SET.filter((t) => t.name !== "apply_patch");
    expect(names(applyEditToolPolicy(noPatch, "gpt-5"))).toContain("edit_file");
    // toolExposure dropping apply_patch for a GPT model leaves edit_file.
    const out = applyModelToolPolicy(EDIT_SET, "gpt-5", {
      toolExposure: [{ models: ["gpt-5*"], drop: ["apply_patch"] }],
    });
    expect(names(out)).toContain("edit_file");
    expect(names(out)).not.toContain("apply_patch");
  });

  it("leaves MCP/plugin tools that share a name alone", () => {
    const mcpPatch: ToolDef = { ...builtin("apply_patch"), source: "mcp" };
    const out = applyEditToolPolicy([builtin("edit_file"), mcpPatch], "claude-sonnet-4-5");
    expect(out).toContain(mcpPatch);
  });
});

describe("wire table", () => {
  function registry(): ToolRegistry {
    const reg = new ToolRegistry();
    for (const t of EDIT_SET) reg.register({ ...t, exposure: "direct" as const });
    reg.register(builtin("bash", "execute", "direct"));
    return reg;
  }

  it("advertises apply_patch to GPT-5 and edit_file to Claude, never both", () => {
    const gpt = listAdvertisedToolNames(registry(), "agent", { model: "gpt-5", deferredWire: true });
    expect(gpt).toContain("apply_patch");
    expect(gpt).not.toContain("edit_file");
    const claude = listAdvertisedToolNames(registry(), "agent", { model: "claude-sonnet-4-5", deferredWire: true });
    expect(claude).toContain("edit_file");
    expect(claude).not.toContain("apply_patch");
    expect(claude).toContain("write_file");
  });

  it("editTool: both keeps the legacy table", () => {
    const both = listAdvertisedToolNames(registry(), "agent", {
      model: "claude-sonnet-4-5",
      editTool: "both",
      deferredWire: true,
    });
    expect(both).toContain("edit_file");
    expect(both).toContain("apply_patch");
  });

  it("without a model id nothing is hidden (callers that pass no model)", () => {
    const anon = listAdvertisedToolNames(registry(), "agent", { deferredWire: true });
    expect(anon).toContain("edit_file");
    expect(anon).toContain("apply_patch");
  });
});
