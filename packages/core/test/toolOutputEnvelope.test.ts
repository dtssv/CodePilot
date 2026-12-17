// Unified output envelope: a tool that returns unbounded output without
// spilling it must still produce a bounded model-visible result, with the
// full body recoverable from the artifact store. Compliant tools that spill
// on their own pass through unchanged.

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { runOneTool } from "@codepilot/agentloop/agent-tools.js";
import { TOOL_RESULT_BACKSTOP_CHARS } from "@codepilot/tools/_shared.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ToolRegistry, type ToolDef } from "@codepilot/toolkernel/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

function harness(dir: string, tool: ToolDef): { deps: AgentDeps; artifacts: ArtifactStore } {
  const tools = new ToolRegistry();
  tools.register(tool);
  const artifacts = new ArtifactStore(join(dir, "artifacts"));
  const deps = {
    tools,
    artifacts,
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: { provider: "anthropic" },
    cwd: dir,
  } as unknown as AgentDeps;
  return { deps, artifacts };
}

function oversizedTool(name: string, body: string): ToolDef {
  return {
    name,
    description: "returns a huge body without spilling",
    inputSchema: z.object({}),
    permission: "read",
    async execute() {
      return { content: body };
    },
  } as never;
}

describe("tool output envelope", () => {
  it("bounds a non-compliant tool's output and spills the full body to an artifact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-"));
    try {
      const body = `START-MARKER\n${"middle filler line\n".repeat(6000)}\nEND-MARKER`;
      expect(body.length).toBeGreaterThan(TOOL_RESULT_BACKSTOP_CHARS);
      const { deps, artifacts } = harness(dir, oversizedTool("huge", body));

      const result = await runOneTool(
        { type: "tool_use", id: "t1", name: "huge", input: {} },
        deps,
        async () => {},
      );

      expect(result.isError).toBe(false);
      expect(result.content.length).toBeLessThan(TOOL_RESULT_BACKSTOP_CHARS);
      expect(result.content).toContain("START-MARKER");
      expect(result.content).toContain("END-MARKER");
      expect(result.content).toContain("chars omitted");
      expect(result.artifactRef).toBeDefined();
      expect(result.content).toContain(result.artifactRef!);

      const full = await artifacts.read(result.artifactRef!);
      expect(full.length).toBe(body.length);
      expect(full).toContain("middle filler line");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves small compliant output untouched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-"));
    try {
      const { deps } = harness(dir, oversizedTool("small", "just fine"));
      const result = await runOneTool(
        { type: "tool_use", id: "t1", name: "small", input: {} },
        deps,
        async () => {},
      );
      expect(result.content).toBe("just fine");
      expect(result.artifactRef).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds error results too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-"));
    try {
      const tool: ToolDef = {
        name: "huge_error",
        description: "fails with a huge body",
        inputSchema: z.object({}),
        permission: "read",
        async execute() {
          return { content: `E\n${"err line\n".repeat(8000)}`, isError: true };
        },
      } as never;
      const { deps } = harness(dir, tool);
      const result = await runOneTool(
        { type: "tool_use", id: "t1", name: "huge_error", input: {} },
        deps,
        async () => {},
      );
      expect(result.isError).toBe(true);
      expect(result.content.length).toBeLessThan(TOOL_RESULT_BACKSTOP_CHARS);
      expect(result.artifactRef).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts secrets in the spilled envelope artifact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-"));
    try {
      const token = "sk-ant-abcdef0123456789abcdef0123";
      const body = `${"pad line\n".repeat(5000)}\nleaked ${token} here\n${"pad line\n".repeat(5000)}`;
      const { deps, artifacts } = harness(dir, oversizedTool("leaky", body));
      const result = await runOneTool(
        { type: "tool_use", id: "t1", name: "leaky", input: {} },
        deps,
        async () => {},
      );
      expect(result.artifactRef).toBeDefined();
      const full = await artifacts.read(result.artifactRef!);
      expect(full).not.toContain(token);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
