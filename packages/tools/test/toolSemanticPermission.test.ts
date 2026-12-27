// End-to-end wiring for the ToolDef semantic permission seam: nested and
// agent-loop execution both consume PermissionEngine.preflightDetailed, so a
// tool-authored refinement is enforced by the normal permission path rather
// than by ad-hoc code inside execute().
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { executeLeafTool } from "../src/executeLeaf.js";
import { ToolRegistry, type ToolContext, type ToolDef } from "@codepilot/kernel/types.js";

function ctx(cwd: string): ToolContext {
  return {
    cwd,
    artifact: async () => join(cwd, "artifact"),
    readArtifact: async () => "",
  };
}

function semanticTool(executed: { count: number }): ToolDef {
  return {
    name: "semantic_write",
    description: "write with input semantics only the tool understands",
    inputSchema: z.object({ path: z.string() }),
    permission: "write",
    checkPermissions(input) {
      const parsed = z.object({ path: z.string() }).safeParse(input);
      if (!parsed.success) return undefined;
      if (parsed.data.path.endsWith(".lock")) {
        return {
          decision: "deny",
          reason: "lock files are immutable through this tool",
        };
      }
      if (parsed.data.path.endsWith(".bin")) {
        return { decision: "ask", reason: "binary output needs review" };
      }
      return undefined;
    },
    async execute() {
      executed.count += 1;
      return { content: "written" };
    },
  } as ToolDef;
}

describe("ToolDef checkPermissions execution wiring", () => {
  it("a semantic ask prompts even when yolo would otherwise allow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-tool-semantic-"));
    try {
      const executed = { count: 0 };
      const tools = new ToolRegistry();
      tools.register(semanticTool(executed));
      const onPermissionRequest = vi.fn(async () => "allow" as const);
      const result = await executeLeafTool(
        "semantic_write",
        { path: "out.bin" },
        {
          tools,
          mode: "agent",
          permissions: new PermissionEngine({ permissionMode: "yolo" }),
          onPermissionRequest,
          ctx: ctx(dir),
        },
      );
      expect(onPermissionRequest).toHaveBeenCalledTimes(1);
      expect(onPermissionRequest.mock.calls[0]![0].reason).toContain("binary output needs review");
      expect(result.isError).not.toBe(true);
      expect(executed.count).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a semantic deny is enforced even when yolo and an allow rule would otherwise allow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-tool-semantic-"));
    try {
      const executed = { count: 0 };
      const tools = new ToolRegistry();
      tools.register(semanticTool(executed));
      const result = await executeLeafTool(
        "semantic_write",
        { path: "out.lock" },
        {
          tools,
          mode: "agent",
          permissions: new PermissionEngine({
            permissionMode: "yolo",
            permissions: { allow: ["semantic_write"] },
          }),
          onPermissionRequest: async () => "allow",
          ctx: ctx(dir),
        },
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("permission denied");
      expect(executed.count).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
