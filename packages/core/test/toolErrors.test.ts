import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { Event } from "../src/types.js";
import { ScriptedChatProvider, textTurn, toolCallTurn } from "./helpers/sessionTestkit.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

describe("structured tool errors", () => {
  it("records validation failures with a machine-readable code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tool-errors-"));
    try {
      const tools = new ToolRegistry();
      tools.register({
        name: "needs_text",
        description: "requires text",
        inputSchema: z.object({ x: z.string() }),
        permission: "read",
        async execute() {
          return { content: "ok" };
        },
      } as never);
      const provider = new ScriptedChatProvider([
        toolCallTurn({
          type: "tool_use",
          id: "call_bad",
          name: "needs_text",
          input: { x: 1 },
        }),
        textTurn("corrected"),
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

      await runAgent({ history: [], userText: "run" }, deps);
      const result = events.find((e) => e.type === "tool_result" && e.toolCallId === "call_bad");
      expect(result).toMatchObject({
        isError: true,
        error: {
          code: "validation_failed",
          retryable: true,
          origin: "runtime",
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
