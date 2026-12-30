import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { seedActivatedToolNames, seedAdvertisedToolNames } from "@codepilot/agentloop/toolSelection.js";
import { Session } from "@codepilot/session/session.js";
import { projectStateRoot } from "@codepilot/platform/projectState.js";
import { readPersistedEvents, textTurn, toolCallTurn, ScriptedChatProvider } from "./helpers/sessionTestkit.js";
import { rmTree } from "./helpers/rmTree.js";

describe("seedAdvertisedToolNames", () => {
  it("unions names across tool_surface events and ignores everything else", () => {
    const set = new Set<string>(["preexisting"]);
    seedAdvertisedToolNames(set, [
      { type: "tool_surface", names: ["bash", "read_file"] },
      { type: "message" } as never,
      { type: "tool_surface", names: ["read_file", "write_file"] },
      { type: "tool_surface" } as never,
    ]);
    expect([...set].sort()).toEqual(["bash", "preexisting", "read_file", "write_file"]);
  });

  it("unions every tool_activation event and ignores malformed or unrelated events", () => {
    const set = new Set<string>(["preexisting"]);
    seedActivatedToolNames(set, [
      { type: "tool_activation", names: ["web_fetch"] },
      { type: "tool_surface", names: ["bash"] },
      { type: "tool_activation", names: ["mcp__srv__doc", "web_fetch"] },
      { type: "tool_activation" } as never,
    ]);
    expect([...set].sort()).toEqual(["mcp__srv__doc", "preexisting", "web_fetch"]);
  });
});

describe("tool_surface durable control event", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) {
      rmTree(projectStateRoot(dir));
      rmTree(dir);
      dir = "";
    }
  });

  function makeSession(id: string, provider: ScriptedChatProvider, config: Record<string, unknown> = {}): Session {
    return new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
        ...config,
      } as never,
      model: "mock",
      provider,
      pluginRuntimes: false,
    });
  }

  async function promptAndWait(s: Session, text: string): Promise<void> {
    expect(await s.turns.prompt(text)).toBe("started");
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const events = readPersistedEvents(s.id);
      const statuses = events.filter((e) => e.type === "status");
      const last = statuses.at(-1) as { status?: string } | undefined;
      if (last?.status === "idle") return;
    }
    throw new Error("session never went idle");
  }

  it("first turn persists the wire surface; steady state does not re-emit", async () => {
    dir = mkdtempSync(join(tmpdir(), "tool-surface-"));
    session = makeSession("test_surface_emit", new ScriptedChatProvider([textTurn("one"), textTurn("two")]));
    await session.lifecycle.init();
    await promptAndWait(session, "first");

    let events = readPersistedEvents(session.id);
    const surfaces = events.filter((e) => e.type === "tool_surface");
    expect(surfaces.length).toBe(1);
    const names = (surfaces[0] as { names: string[] }).names;
    expect(names.length).toBeGreaterThan(0);
    // Stored in wire advertisement order (not re-sorted) so reload keeps the
    // same tools prefix for prompt-cache continuity.
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("bash");
    expect(names).toContain("write_file");

    await promptAndWait(session, "second");
    events = readPersistedEvents(session.id);
    expect(events.filter((e) => e.type === "tool_surface").length).toBe(1);
  }, 20000);

  it("reload reseeds the monotonic union from the durable log", async () => {
    dir = mkdtempSync(join(tmpdir(), "tool-surface-"));
    session = makeSession("test_surface_reload", new ScriptedChatProvider([textTurn("one"), textTurn("two")]));
    await session.lifecycle.init();
    await promptAndWait(session, "first");
    const names = (readPersistedEvents(session.id).find((e) => e.type === "tool_surface") as { names: string[] }).names;
    const beforeDispose = session as unknown as {
      advertisedToolNames: Set<string>;
    };
    for (const n of names) expect(beforeDispose.advertisedToolNames.has(n)).toBe(true);
    await session.lifecycle.dispose();
    session = undefined;

    // A fresh open starts with an empty in-memory union; loading must reseed it
    // from the log so the wire cannot silently shrink after a restart.
    const reopened = makeSession("test_surface_reload", new ScriptedChatProvider([textTurn("two")]));
    await reopened.lifecycle.init();
    session = reopened;
    const reseeded = (reopened as unknown as { advertisedToolNames: Set<string> }).advertisedToolNames;
    for (const n of names) expect(reseeded.has(n)).toBe(true);
    expect(reseeded.size).toBe(names.length);
  }, 20000);

  it("discovery leaves the wire and cacheable tool prefix unchanged", async () => {
    dir = mkdtempSync(join(tmpdir(), "tool-surface-"));
    const provider = new ScriptedChatProvider([
      toolCallTurn({
        type: "tool_use",
        id: "call_search",
        name: "code_mode",
        input: { code: 'return await tools.search("web_fetch");' },
      }),
      textTurn("done"),
    ]);
    session = makeSession("test_search_wire_stable", provider);
    await session.lifecycle.init();
    await promptAndWait(session, "search");

    const events = readPersistedEvents(session.id);
    expect(events.filter((e) => e.type === "tool_activation")).toHaveLength(0);
    const live = (session as unknown as { activatedToolNames: Set<string> }).activatedToolNames;
    expect(live.size).toBe(0);

    const firstWire = (provider.calls[0]?.tools ?? []).map((t) => t.name);
    const nextWire = (provider.calls[1]?.tools ?? []).map((t) => t.name);
    expect(nextWire).toEqual(firstWire);
    expect(nextWire).not.toContain("web_fetch");
  }, 30000);

  it("discovers task_team and task_batch through code_mode tools.search without changing the next wire", async () => {
    dir = mkdtempSync(join(tmpdir(), "task-tool-discovery-"));
    const provider = new ScriptedChatProvider([
      toolCallTurn({
        type: "tool_use",
        id: "call_search_tasks",
        name: "code_mode",
        input: { code: 'return [await tools.search("team"), await tools.search("csv")];' },
      }),
      textTurn("done"),
    ]);
    session = makeSession("test_task_tools_discovery", provider);
    await session.lifecycle.init();
    await promptAndWait(session, "find team tools");

    const initialWire = (provider.calls[0]?.tools ?? []).map((t) => t.name);
    expect(initialWire).toContain("task");
    expect(initialWire).not.toContain("task_team");
    expect(initialWire).not.toContain("task_batch");

    const events = readPersistedEvents(session.id);
    expect(events.filter((e) => e.type === "tool_activation")).toHaveLength(0);

    const nextWire = (provider.calls[1]?.tools ?? []).map((t) => t.name);
    expect(nextWire).toEqual(initialWire);
    expect(nextWire).not.toContain("task_team");
    expect(nextWire).not.toContain("task_batch");
  }, 30000);

  it("advertises task_team and task_batch directly when code_mode is disabled", async () => {
    dir = mkdtempSync(join(tmpdir(), "task-tool-direct-"));
    const provider = new ScriptedChatProvider([textTurn("ok")]);
    session = makeSession("test_task_tools_code_mode_off", provider, { codeMode: { enabled: false } });
    await session.lifecycle.init();
    await promptAndWait(session, "hi");

    const wire = (provider.calls[0]?.tools ?? []).map((t) => t.name);
    expect(wire).toContain("task");
    expect(wire).toContain("task_team");
    expect(wire).toContain("task_batch");
    expect(wire).not.toContain("code_mode");
  }, 30000);

  it("a nested goal status reaches the session as a goal_status event", async () => {
    dir = mkdtempSync(join(tmpdir(), "tool-surface-"));
    const provider = new ScriptedChatProvider([
      toolCallTurn({
        type: "tool_use",
        id: "call_goal",
        name: "code_mode",
        input: {
          code: 'return await tools.call("goal", { action: "status", status: "completed", reason: "green" });',
        },
      }),
      textTurn("done"),
    ]);
    session = makeSession("test_nested_goal_status", provider);
    await session.lifecycle.init();
    await promptAndWait(session, "finish");
    const status = readPersistedEvents(session.id).find((e) => e.type === "goal_status");
    expect(status).toMatchObject({ status: "completed", reason: "green" });
  }, 30000);

  it("a running goal round advertises goal; an ordinary turn does not", async () => {
    dir = mkdtempSync(join(tmpdir(), "tool-surface-"));
    const provider = new ScriptedChatProvider([textTurn("one"), textTurn("two")]);
    session = makeSession("test_goal_wire", provider);
    await session.lifecycle.init();
    await promptAndWait(session, "ordinary");
    expect((provider.calls[0]?.tools ?? []).map((t) => t.name)).not.toContain("goal");

    session.introspection.emitGoalProgress({ round: 1, status: "running" });
    await promptAndWait(session, "round 1");
    expect((provider.calls.at(-1)?.tools ?? []).map((t) => t.name)).toContain("goal");
  }, 30000);
});
