import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { seedAdvertisedToolNames } from "@codepilot/agentloop/toolSelection.js";
import { Session } from "../src/session/session.js";
import { projectStateRoot } from "@codepilot/paths/projectState.js";
import { readPersistedEvents, textTurn, ScriptedChatProvider } from "./helpers/sessionTestkit.js";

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
});

describe("tool_surface durable control event", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) {
      rmSync(projectStateRoot(dir), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
      dir = "";
    }
  });

  function makeSession(id: string, provider: ScriptedChatProvider): Session {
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
    expect([...names].sort()).toEqual(names);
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
    const beforeDispose = session as unknown as { advertisedToolNames: Set<string> };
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
});
