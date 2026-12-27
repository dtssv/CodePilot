import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { FallbackProvider } from "@codepilot/providers/fallback.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { Event } from "../src/types.js";
import { errorTurn, ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

describe("provider failover observability", () => {
  it("persists the backup provider and model on the request timing record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "failover-observe-"));
    try {
      const primary = new ScriptedChatProvider([errorTurn("provider overloaded")]);
      primary.defaultModel = "primary-model";
      const backup = new ScriptedChatProvider([textTurn("backup answer")]);
      backup.defaultModel = "backup-model";
      Object.defineProperty(primary, "name", { value: "primary" });
      Object.defineProperty(backup, "name", { value: "backup" });
      const provider = new FallbackProvider([primary, backup]);
      const events: Event[] = [];
      const deps: AgentDeps = {
        provider,
        tools: new ToolRegistry(),
        artifacts: new ArtifactStore(join(dir, "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
        redactText: redactSecrets,
        config: { provider: "openai", model: "primary-model" },
        cwd: dir,
        maxTurns: 2,
        onEvent: (e) => void events.push(e),
      };

      const result = await runAgent({ history: [], userText: "hello" }, deps);
      expect(result.finalText).toContain("backup answer");
      const request = events.find((e) => e.type === "request") as Extract<Event, { type: "request" }> | undefined;
      expect(request).toMatchObject({
        provider: "backup",
        model: "backup-model",
        ok: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
