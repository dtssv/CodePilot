// Tool-emitted goal_request / goal_status events carry the persistent goalId
// assigned to the goal loop, and persistence/replay keeps them correlated with
// goal_progress across session restarts.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectStateRoot } from "@codepilot/platform/projectState.js";

import { Session } from "@codepilot/session/session.js";
import { SESSIONS_DIR, sessionPath } from "@codepilot/session/sessionUtils.js";
import { reconstructGoalState } from "@codepilot/subagent/goal.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPersistedEvents, ScriptedChatProvider, textTurn, toolCallTurn } from "./helpers/sessionTestkit.js";

const tempHome = process.env.HOME ?? tmpdir();

function makeSession(
  id: string,
  dir: string,
  provider: ScriptedChatProvider,
  onGoalRequest?: ConstructorParameters<typeof Session>[1]["onGoalRequest"],
): Session {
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
    ...(onGoalRequest ? { onGoalRequest } : {}),
  });
}

async function promptAndWait(session: Session, text: string): Promise<void> {
  expect(await session.turns.prompt(text)).toBe("started");
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const statuses = readPersistedEvents(session.id).filter((e) => e.type === "status");
    const last = statuses.at(-1) as { status?: string } | undefined;
    if (last?.status === "idle") return;
  }
  throw new Error("session never went idle");
}

describe("tool-emitted goal events carry persistent goalId", () => {
  let dir = "";
  const ids: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tempHome, "goal-tool-events-"));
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

  it("stamps goal_request and goal_status and replays the same goal state after reload", async () => {
    const id = `goal_tool_events_${Date.now()}`;
    ids.push(id);
    const requests: Array<{ objective: string; maxRounds?: number | undefined; reason?: string | undefined; goalId?: string | undefined }> = [];
    const provider = new ScriptedChatProvider(
      [
        toolCallTurn({
          type: "tool_use",
          id: "call_goal_start",
          name: "goal",
          input: { action: "start", objective: "ship feature", maxRounds: 4, reason: "multi-step" },
        }),
        textTurn("started"),
        toolCallTurn({
          type: "tool_use",
          id: "call_goal_status",
          name: "goal",
          input: { action: "status", status: "completed", reason: "verified green" },
        }),
        textTurn("done"),
      ],
      textTurn("Session title"),
    );
    const session = makeSession(id, dir, provider, async (req) => {
      requests.push(req);
      return true;
    });
    await session.lifecycle.init();

    await promptAndWait(session, "start the goal");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.objective).toBe("ship feature");
    expect(requests[0]?.goalId).toMatch(/^goal_/);
    const goalId = requests[0]!.goalId!;

    const requested = readPersistedEvents(id).find((e) => e.type === "goal_request");
    expect(requested).toMatchObject({
      type: "goal_request",
      goalId,
      objective: "ship feature",
      maxRounds: 4,
      reason: "multi-step",
    });

    await session.introspection.emitGoalProgress({
      goalId,
      objective: "ship feature",
      round: 1,
      status: "running",
      maxRounds: 4,
      maxStalls: 3,
      stalls: 0,
    });
    await promptAndWait(session, "report completion");

    const onDisk = readPersistedEvents(id);
    const status = onDisk.find((e) => e.type === "goal_status");
    expect(status).toMatchObject({
      type: "goal_status",
      goalId,
      status: "completed",
      reason: "verified green",
    });
    expect(reconstructGoalState(onDisk)).toMatchObject({
      goalId,
      objective: "ship feature",
      status: "completed",
      reason: "verified green",
      round: 1,
    });
    await session.lifecycle.dispose();

    const reopened = makeSession(id, dir, new ScriptedChatProvider([]));
    await reopened.lifecycle.init();
    const reloaded = reopened.history.getHistory();
    expect(reloaded.find((e) => e.type === "goal_request")).toMatchObject({ goalId, objective: "ship feature" });
    expect(reloaded.find((e) => e.type === "goal_status")).toMatchObject({ goalId, status: "completed", reason: "verified green" });
    expect(reconstructGoalState(reloaded)).toMatchObject({
      goalId,
      objective: "ship feature",
      status: "completed",
      reason: "verified green",
    });
    await reopened.lifecycle.dispose();
  }, 30_000);

  it("stamps a goal_status emitted after reopen with the persisted running goalId", async () => {
    const id = `goal_tool_resume_${Date.now()}`;
    ids.push(id);
    const first = makeSession(id, dir, new ScriptedChatProvider([]));
    await first.lifecycle.init();
    await first.introspection.emitGoalProgress({
      goalId: "goal_persisted_restart",
      objective: "resume after restart",
      round: 1,
      status: "running",
      maxRounds: 4,
      maxStalls: 3,
      stalls: 0,
    });
    await first.lifecycle.dispose();

    const resumed = makeSession(
      id,
      dir,
      new ScriptedChatProvider(
        [
          toolCallTurn({
            type: "tool_use",
            id: "call_goal_status_resumed",
            name: "goal",
            input: { action: "status", status: "completed", reason: "picked up after restart" },
          }),
          textTurn("done"),
        ],
        textTurn("Resumed title"),
      ),
    );
    await resumed.lifecycle.init();
    await promptAndWait(resumed, "continue");

    const onDisk = readPersistedEvents(id);
    expect(onDisk.find((e) => e.type === "goal_status")).toMatchObject({
      type: "goal_status",
      goalId: "goal_persisted_restart",
      status: "completed",
      reason: "picked up after restart",
    });
    expect(reconstructGoalState(onDisk)).toMatchObject({
      goalId: "goal_persisted_restart",
      objective: "resume after restart",
      status: "completed",
      reason: "picked up after restart",
      round: 1,
    });
    await resumed.lifecycle.dispose();
  }, 30_000);
});
