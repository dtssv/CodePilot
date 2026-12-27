// Structured goal progress is durable in the session JSONL; replay rebuilds
// the goal's id, round, stall count, and terminal outcome deterministically.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectStateRoot } from "@codepilot/platform/projectState.js";

import { Session } from "@codepilot/session/session.js";
import { SESSIONS_DIR, sessionPath } from "@codepilot/session/sessionUtils.js";
import { reconstructGoalState } from "@codepilot/subagent/goal.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPersistedEvents, ScriptedChatProvider } from "./helpers/sessionTestkit.js";

const tempHome = process.env.HOME ?? tmpdir();

function makeSession(id: string, dir: string): Session {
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
    provider: new ScriptedChatProvider([]),
    pluginRuntimes: false,
  });
}

describe("goal progress JSONL persistence and replay", () => {
  let dir = "";
  const ids: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tempHome, "goal-persist-"));
  });

  afterEach(() => {
    for (const id of ids.splice(0)) {
      for (const suffix of ["jsonl", "title", "cwd", "state", "history.md", "inbox", "inbox.lock"]) {
        const p = `${sessionPath(id).replace(/\.jsonl$/, `.${suffix}`)}`;
        if (existsSync(p)) rmSync(p, { force: true });
      }
    }
    if (dir) {
      rmSync(projectStateRoot(dir), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
    void SESSIONS_DIR;
  });

  it("persists per-round structured goal progress and reconstructs it after reload", async () => {
    const id = `goal_persist_${Date.now()}`;
    ids.push(id);
    const first = makeSession(id, dir);
    await first.lifecycle.init();
    await first.introspection.emitGoalProgress({
      goalId: "g-1",
      objective: "ship the feature",
      round: 1,
      status: "running",
      maxRounds: 5,
      maxStalls: 3,
      stalls: 0,
    });
    await first.introspection.emitGoalProgress({
      goalId: "g-1",
      objective: "ship the feature",
      round: 1,
      status: "running",
      maxRounds: 5,
      maxStalls: 3,
      stalls: 1,
      progress: false,
    });
    await first.introspection.emitGoalProgress({
      goalId: "g-1",
      objective: "ship the feature",
      round: 2,
      status: "completed",
      maxRounds: 5,
      maxStalls: 3,
      stalls: 1,
      progress: true,
      reason: "verified green",
    });
    await first.lifecycle.dispose();

    const onDisk = readPersistedEvents(id).filter((e) => e.type === "goal_progress");
    expect(onDisk).toHaveLength(3);
    expect(onDisk[0]).toMatchObject({
      goalId: "g-1",
      objective: "ship the feature",
      round: 1,
      status: "running",
      maxRounds: 5,
      maxStalls: 3,
      stalls: 0,
    });
    expect(onDisk[1]).toMatchObject({ goalId: "g-1", round: 1, status: "running", stalls: 1, progress: false });
    expect(onDisk[2]).toMatchObject({ goalId: "g-1", round: 2, status: "completed", reason: "verified green", progress: true });

    // Replaying the persisted log reconstructs the same terminal goal state.
    expect(reconstructGoalState(readPersistedEvents(id))).toMatchObject({
      goalId: "g-1",
      objective: "ship the feature",
      maxRounds: 5,
      maxStalls: 3,
      round: 2,
      status: "completed",
      reason: "verified green",
    });

    // Reopening the session sees the same events and state from disk.
    const reopened = makeSession(id, dir);
    await reopened.lifecycle.init();
    const reloaded = reopened.history.getHistory();
    expect(reloaded.filter((e) => e.type === "goal_progress")).toHaveLength(3);
    expect(reconstructGoalState(reloaded)).toMatchObject({
      goalId: "g-1",
      round: 2,
      status: "completed",
    });
    await reopened.lifecycle.dispose();
  }, 30_000);
});
