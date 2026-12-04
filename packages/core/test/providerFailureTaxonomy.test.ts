import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runAgent, type AgentDeps } from "../src/agent/agent.js";
import { withProviderErrorTaxonomy } from "../src/providers/errorTaxonomy.js";
import { PermissionEngine } from "../src/permissions/permissions.js";
import { ArtifactStore } from "../src/tools/artifacts.js";
import { ToolRegistry } from "../src/tools/types.js";
import type { Event } from "../src/types.js";
import { ScriptedChatProvider, errorTurn, textTurn } from "./helpers/sessionTestkit.js";

describe("provider failure taxonomy", () => {
  it("annotates provider error events without replacing explicit metadata", async () => {
    const implicit = new ScriptedChatProvider([errorTurn("OpenAI 413: request entity too large")]);
    const wrapped = withProviderErrorTaxonomy(implicit);
    expect(withProviderErrorTaxonomy(implicit)).toBe(wrapped);
    expect(withProviderErrorTaxonomy(wrapped)).toBe(wrapped);
    const events = [];
    for await (const event of wrapped.stream({
      model: "mock",
      messages: [],
      tools: [],
    })) events.push(event);
    expect(events[0]).toMatchObject({ kind: "error", failureKind: "payload_too_large" });

    const explicit = new ScriptedChatProvider([
      [{ kind: "error", message: "gateway stopped", failureKind: "fatal" }],
    ]);
    const explicitEvents = [];
    for await (const event of withProviderErrorTaxonomy(explicit).stream({
      model: "mock",
      messages: [],
      tools: [],
    })) explicitEvents.push(event);
    expect(explicitEvents[0]).toMatchObject({ kind: "error", failureKind: "fatal" });
  });

  it("uses structured failure metadata before message classification for retry recovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provider-taxonomy-"));
    try {
      const provider = new ScriptedChatProvider([
        [{ kind: "error", message: "prompt is too long", failureKind: "payload_too_large" }],
        textTurn("recovered"),
      ]);
      const events: Event[] = [];
      const deps: AgentDeps = {
        provider,
        tools: new ToolRegistry(),
        artifacts: new ArtifactStore(join(dir, "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
        config: { provider: "openai", model: "mock" },
        cwd: dir,
        maxTurns: 2,
        onEvent: (e) => void events.push(e),
      };

      const result = await runAgent({ history: [], userText: "run" }, deps);
      expect(result.error).toBeUndefined();
      expect(events.some((e) =>
        e.type === "retry" &&
        e.reason.includes("request too large") &&
        !e.reason.includes("context overflow")
      )).toBe(true);
      expect(events.some((e) => e.type === "request" && e.failureKind === "payload_too_large")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
