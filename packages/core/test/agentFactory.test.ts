import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactSecrets } from "@codepilot/trust/redact.js";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, randomUUID: vi.fn() };
});

import { randomUUID } from "node:crypto";
import { defaultAgentFactory, runAgent, type AgentDeps, type AgentFactory } from "@codepilot/agentloop/agent.js";
import { Session } from "@codepilot/session/session.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { Event } from "../src/types.js";
import { ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";

function deterministicIds(): void {
  let n = 0;
  vi.mocked(randomUUID).mockImplementation(() => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}` as never);
}

describe("agent factory contract", () => {
  let dir = "";

  beforeEach(() => {
    deterministicIds();
  });

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
    vi.restoreAllMocks();
  });

  it("defaultAgentFactory().run is byte-identical to direct runAgent for a fixed fixture", async () => {
    dir = mkdtempSync(join(tmpdir(), "agent-factory-"));
    const time = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    const makeDeps = (events: Event[]): AgentDeps => ({
      provider: new ScriptedChatProvider([textTurn("fixed answer")]),
      tools: new ToolRegistry(),
      artifacts: new ArtifactStore(join(dir, "artifacts")),
      permissions: new PermissionEngine({ permissionMode: "yolo" }),
      redactText: redactSecrets,
      config: { provider: "openai", model: "mock" },
      cwd: dir,
      maxTurns: 2,
      onEvent: (e) => void events.push(e),
    });

    const directEvents: Event[] = [];
    deterministicIds();
    await runAgent({ history: [], userText: "go" }, makeDeps(directEvents));

    const factoryEvents: Event[] = [];
    deterministicIds();
    await defaultAgentFactory().run({ history: [], userText: "go" }, makeDeps(factoryEvents));

    expect(factoryEvents).toEqual(directEvents);
    expect(JSON.stringify(factoryEvents)).toBe(JSON.stringify(directEvents));
    time.mockRestore();
  });

  it("Session resolves the built-in runtime through its injected agent factory", async () => {
    dir = mkdtempSync(join(tmpdir(), "agent-factory-session-"));
    let runs = 0;
    const countingFactory: AgentFactory = (opts) => ({
      run: (input, deps) => {
        runs += 1;
        return defaultAgentFactory(opts).run(input, deps);
      },
    });
    const id = `agent_factory_${Math.random().toString(16).slice(2)}`;
    const session = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoMemoryEnabled: false,
      } as never,
      model: "mock",
      provider: new ScriptedChatProvider([textTurn("ok")]),
      pluginRuntimes: false,
      agentFactory: countingFactory,
    });
    try {
      await session.lifecycle.init();
      expect(await session.turns.prompt("go")).toBe("started");
      for (let i = 0; i < 200 && !session.history.getEvents().some((e) => e.type === "status" && e.status === "idle"); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(runs).toBe(1);
    } finally {
      await session.lifecycle.dispose().catch(() => undefined);
      rmSync(sessionPath(id), { force: true });
    }
  });
});
