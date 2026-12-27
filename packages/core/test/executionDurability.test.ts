import { mkdtempSync, rmSync } from "node:fs";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { executeLeafTool } from "@codepilot/tools/executeLeaf.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { Event } from "../src/types.js";
import { emptyObjectSchema, ScriptedChatProvider, textTurn, toolCallTurn, unansweredToolUseIds } from "./helpers/sessionTestkit.js";

describe("execution durability ordering", () => {
  it("emits the dispatch marker before a mutating tool body runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "exec-durable-"));
    try {
      const tools = new ToolRegistry();
      let startedBeforeBody = false;
      let sideEffects = 0;
      tools.register({
        name: "mutate",
        description: "mutating test tool",
        inputSchema: emptyObjectSchema,
        permission: "write",
        async execute() {
          sideEffects += 1;
          startedBeforeBody = events.some((e) => e.type === "tool_started" && e.toolCallId === "call_mutate");
          return { content: "mutated" };
        },
      } as never);

      const provider = new ScriptedChatProvider([
        toolCallTurn({
          type: "tool_use",
          id: "call_mutate",
          name: "mutate",
          input: {},
        }),
        textTurn("finished"),
      ]);
      const events: Event[] = [];
      const deps: AgentDeps = {
        provider,
        tools,
        artifacts: new ArtifactStore(join(dir, "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
        redactText: redactSecrets,
        config: { provider: "openai", model: "mock" },
        cwd: dir,
        maxTurns: 3,
        onEvent: (e) => void events.push(e),
      };

      const result = await runAgent({ history: [], userText: "mutate" }, deps);
      expect(sideEffects).toBe(1);
      expect(startedBeforeBody).toBe(true);
      expect(result.finalText).toContain("finished");
      expect(unansweredToolUseIds(events.filter((e) => e.type === "tool_call" || e.type === "tool_result"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not execute a nested side effect when its write-ahead lifecycle row cannot persist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "exec-nested-wal-"));
    try {
      const tools = new ToolRegistry();
      let sideEffects = 0;
      tools.register({
        name: "mutate",
        description: "mutating nested test tool",
        inputSchema: emptyObjectSchema,
        permission: "write",
        async execute() {
          sideEffects += 1;
          return { content: "mutated" };
        },
      } as never);
      await expect(
        executeLeafTool(
          "mutate",
          {},
          {
            tools,
            mode: "agent",
            permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
            ctx: {
              cwd: dir,
              artifact: async () => "artifact",
              readArtifact: async () => "",
              toolCallId: "outer_code",
              emitEvent: async (e) => {
                if (e.type === "tool_invocation" && e.phase === "started") {
                  throw new Error("write-ahead unavailable");
                }
              },
            },
          },
        ),
      ).rejects.toThrow("write-ahead unavailable");
      expect(sideEffects).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not report nested success when terminal lifecycle publication fails after execution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "exec-nested-terminal-"));
    try {
      const tools = new ToolRegistry();
      let sideEffects = 0;
      tools.register({
        name: "mutate",
        description: "mutating nested test tool",
        inputSchema: emptyObjectSchema,
        permission: "write",
        async execute() {
          sideEffects += 1;
          return { content: "mutated" };
        },
      } as never);
      await expect(
        executeLeafTool(
          "mutate",
          {},
          {
            tools,
            mode: "agent",
            permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
            ctx: {
              cwd: dir,
              artifact: async () => "artifact",
              readArtifact: async () => "",
              toolCallId: "outer_code",
              emitEvent: async (e) => {
                if (e.type === "tool_invocation" && e.phase === "finished") {
                  throw new Error("terminal publication unavailable");
                }
              },
            },
          },
        ),
      ).rejects.toThrow("terminal publication unavailable");
      // The side effect cannot be retracted; fail-closed means the caller must
      // not see a false success when its terminal evidence could not be written.
      expect(sideEffects).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
