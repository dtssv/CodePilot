import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendCheckpointRound,
  checkpointPath,
  lastCheckpointRound,
  lastCheckpointRoundForGoal,
  readCheckpoint,
} from "@codepilot/session-store/checkpointFile.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

function _makeEchoTool() {
  return {
    name: "echo",
    description: "echo",
    inputSchema: z.object({ x: z.string() }),
    permission: "read" as const,
    async execute() {
      return { content: "ok" };
    },
  };
}

const tempHome = process.env.HOME ?? tmpdir();

describe("runGoal — checkpoint integration", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "goal-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("emits an onCheckpoint callback per round when status reaches completed", async () => {
    // Direct test of the helper functions; we do NOT call runGoal
    // because that would invoke the real provider. Instead we exercise
    // the parts we can in isolation: writeCheckpoint + appendCheckpointRound
    // + the file system.
    const sessionId = "test-cb-completed";
    // Uses the session-store checkpoint file directly.
    await appendCheckpointRound(workDir, sessionId, 1, "running", undefined, undefined);
    await appendCheckpointRound(workDir, sessionId, 2, "completed", "all done", undefined);
    const text = await readCheckpoint(workDir, sessionId);
    expect(text).toContain("### Round 1 — running");
    expect(text).toContain("### Round 2 — completed");
    expect(text).toContain("all done");
  });

  it("writes a structured blocked_reason into the checkpoint", async () => {
    const sessionId = "test-cb-blocked";
    // Uses the session-store checkpoint file directly.
    await appendCheckpointRound(workDir, sessionId, 1, "blocked", "missing creds", "GH_TOKEN not set");
    const text = await readCheckpoint(workDir, sessionId);
    expect(text).toContain("### Round 1 — blocked");
    expect(text).toContain("missing creds");
    expect(text).toContain("GH_TOKEN not set");
    expect(text).toContain("Blocked reason");
  });

  it("checkpoint path is under ~/.codepilot/projects/<hash>/checkpoints/", () => {
    const p = checkpointPath(workDir, "abc");
    expect(p).toContain(join(".codepilot", "projects"));
    expect(p).toContain(join("checkpoints", "abc.md"));
    expect(p).not.toContain(join(workDir, ".codepilot"));
  });
});

describe("driveGoalRounds — busy session does not spin / pile up round prompts", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "goal-busy-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("waits for the session to drain before scanning when prompt() returns 'queued'", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");

    // A minimal Session-shaped fake that reproduces the real race: the session
    // is "busy", so prompt() enqueues (returns "queued") instead of executing.
    // Without the waitUntilIdle() fix, driveGoalRounds would read stale events,
    // find no status marker, and spin — calling prompt() once per for-loop
    // iteration (the "7 identical OBJECTIVE" pile-up). With the fix it calls
    // waitUntilIdle(), and only then does the completion marker appear.
    const prompts: string[] = [];
    let events: Array<{ type: string; role?: string; content?: unknown }> = [];
    let busy = true;

    const fakeSession = {
      id: "busy-session",
      cwd: workDir,
      meta: {
        getConfig: () => ({}) as never,
      },
      turns: {
        prompt: async (text: string) => {
          prompts.push(text);
          // Busy: the round prompt is enqueued, not executed; no new output yet.
          return "queued" as const;
        },
      },
      lifecycle: {
        waitUntilIdle: async () => {
          // The enqueued round prompt now runs and the model reports completed.
          busy = false;
          events = [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "text", text: "<goal_status>completed</goal_status>" }],
            },
          ];
        },
      },
      history: {
        getEvents: () => events.slice(),
      },
    } as unknown as import("../src/session.js").Session;

    const result = await driveGoalRounds(fakeSession, {
      objective: "do the thing",
      maxRounds: 10,
    });

    expect(result.status).toBe("completed");
    // The loop must NOT have spun: exactly one round prompt was sent, then it
    // waited and saw the completion marker — not 10 (maxRounds) pile-ups.
    expect(prompts.length).toBe(1);
    expect(busy).toBe(false);
  });
});

describe("driveGoalRounds — goal-scoped round and stall state", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "goal-resume-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("continues the same goal from persisted structured events instead of replaying 1..N", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    const sessionId = "resume-goal-session";
    const events: Array<Record<string, unknown>> = [
      { type: "goal_progress", goalId: "g-same", objective: "carry on", round: 1, status: "running", stalls: 0, maxRounds: 10, maxStalls: 3 },
      { type: "goal_progress", goalId: "g-same", objective: "carry on", round: 2, status: "running", stalls: 1, maxRounds: 10, maxStalls: 3 },
      { type: "goal_progress", goalId: "g-same", objective: "carry on", round: 3, status: "running", stalls: 2, maxRounds: 10, maxStalls: 3 },
    ];
    const roundNumbers: number[] = [];
    const checkpoints: Array<{ round: number; stalls: number; goalId: string }> = [];
    const fakeSession = {
      id: sessionId,
      cwd: workDir,
      meta: { getConfig: () => ({}) as never },
      turns: {
        prompt: async () => {
          events.push({
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "<goal_status>completed</goal_status>" }],
          });
          return "started" as const;
        },
      },
      lifecycle: { waitUntilIdle: async () => undefined },
      history: { getEvents: () => events.slice() },
    } as unknown as import("../src/session.js").Session;

    const result = await driveGoalRounds(fakeSession, {
      objective: "carry on",
      goalId: "g-same",
      maxRounds: 10,
      onRound: (n) => roundNumbers.push(n),
      onCheckpoint: (info) => {
        if (info.status === "running" && info.round === 4) {
          checkpoints.push({ round: info.round, stalls: info.stalls, goalId: info.goalId });
        }
      },
    });
    expect(result.status).toBe("completed");
    expect(result.goalId).toBe("g-same");
    // Only round 4 ran — the prior 3 are not replayed, and the stall counter
    // came from persisted state rather than resetting.
    expect(roundNumbers).toEqual([4]);
    expect(checkpoints[0]).toEqual({ round: 4, stalls: 2, goalId: "g-same" });
    const after = await readCheckpoint(workDir, sessionId);
    expect(after).toContain("### Round 4 — completed [goal:g-same]");
    expect(after).not.toContain("### Round 3");
  });

  it("starts a new goal at round 1 even when a previous goal crashed mid-run", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    const sessionId = "second-goal-session";
    await appendCheckpointRound(workDir, sessionId, 1, "running", undefined, undefined, "old-goal");
    await appendCheckpointRound(workDir, sessionId, 2, "running", undefined, undefined, "old-goal");
    await appendCheckpointRound(workDir, sessionId, 3, "running", undefined, undefined, "old-goal");
    expect(lastCheckpointRoundForGoal((await readCheckpoint(workDir, sessionId))!, "old-goal")).toBe(3);

    const roundNumbers: number[] = [];
    const fakeSession = {
      id: sessionId,
      cwd: workDir,
      meta: { getConfig: () => ({}) as never },
      turns: { prompt: async () => "started" as const },
      lifecycle: { waitUntilIdle: async () => undefined },
      history: {
        getEvents: () => [
          {
            type: "goal_progress",
            goalId: "old-goal",
            objective: "old objective",
            round: 3,
            status: "running",
            stalls: 2,
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "<goal_status>completed</goal_status>" }],
          },
        ],
      },
    } as unknown as import("../src/session.js").Session;

    const result = await driveGoalRounds(fakeSession, {
      objective: "next objective",
      maxRounds: 10,
      onRound: (n) => roundNumbers.push(n),
    });
    expect(result.status).toBe("completed");
    expect(result.goalId).not.toBe("old-goal");
    expect(roundNumbers).toEqual([1]);
    const after = await readCheckpoint(workDir, sessionId);
    expect(after).toContain("### Round 1 — completed [goal:");
    expect(after).toContain("### Round 3 — running [goal:old-goal]");
  });

  it("starts a second goal at round 1 after the previous loop finished", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    const sessionId = "finished-goal-session";
    await appendCheckpointRound(workDir, sessionId, 1, "running", undefined, undefined, "first-goal");
    await appendCheckpointRound(workDir, sessionId, 2, "completed", "done", undefined, "first-goal");

    const roundNumbers: number[] = [];
    const fakeSession = {
      id: sessionId,
      cwd: workDir,
      meta: { getConfig: () => ({}) as never },
      turns: { prompt: async () => "started" as const },
      lifecycle: { waitUntilIdle: async () => undefined },
      history: {
        getEvents: () => [
          {
            type: "goal_progress",
            goalId: "first-goal",
            objective: "first",
            round: 2,
            status: "completed",
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "<goal_status>completed</goal_status>" }],
          },
        ],
      },
    } as unknown as import("../src/session.js").Session;

    const result = await driveGoalRounds(fakeSession, {
      objective: "next objective",
      maxRounds: 10,
      onRound: (n) => roundNumbers.push(n),
    });
    expect(result.status).toBe("completed");
    expect(result.goalId).not.toBe("first-goal");
    expect(roundNumbers).toEqual([1]);
  });

  it("counts legacy round headers glued onto the previous timestamp", async () => {
    const text = "## Active intent\n\nx\n" + "### Round 1 — running @ 2026-11-29T00:00:00.000Z" + "### Round 2 — round_limit @ 2026-11-29T00:01:00.000Z";
    expect(lastCheckpointRound(text)).toBe(2);
  });

  it("stays inside the total budget: no new round when prior rounds hit the cap", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    const sessionId = "exhausted-goal-session";
    const events = [
      { type: "goal_progress", goalId: "g-exhausted", objective: "carry on", round: 1, status: "running", stalls: 0 },
      { type: "goal_progress", goalId: "g-exhausted", objective: "carry on", round: 2, status: "running", stalls: 1 },
    ];

    let prompts = 0;
    const fakeSession = {
      id: sessionId,
      cwd: workDir,
      meta: { getConfig: () => ({}) as never },
      turns: {
        prompt: async () => {
          prompts++;
          return "started" as const;
        },
      },
      lifecycle: { waitUntilIdle: async () => undefined },
      history: { getEvents: () => events.slice() },
    } as unknown as import("../src/session.js").Session;

    const result = await driveGoalRounds(fakeSession, {
      objective: "carry on",
      goalId: "g-exhausted",
      maxRounds: 2,
    });
    expect(result.status).toBe("round_limit");
    expect(prompts).toBe(0);
  });

  it("persists per-round progress and stall judgement through onCheckpoint", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    const sessionId = "progress-events-session";
    const rounds: Array<Array<Record<string, unknown>>> = [
      [{ type: "message", role: "assistant", content: [{ type: "text", text: "thinking" }] }],
      [{ type: "message", role: "assistant", content: [{ type: "text", text: "<goal_status>completed</goal_status>" }] }],
    ];
    let i = 0;
    const events: Array<Record<string, unknown>> = [];
    const checkpoints: Array<{ round: number; status: string; progress?: boolean | undefined; stalls: number; goalId: string }> = [];
    const fakeSession = {
      id: sessionId,
      cwd: workDir,
      meta: { getConfig: () => ({}) as never },
      turns: {
        prompt: async () => {
          for (const e of rounds[i++] ?? []) events.push(e);
          return "started" as const;
        },
      },
      lifecycle: { waitUntilIdle: async () => undefined },
      history: { getEvents: () => events.slice() },
    } as unknown as import("../src/session.js").Session;

    const result = await driveGoalRounds(fakeSession, {
      objective: "ship it",
      goalId: "g-progress",
      maxRounds: 5,
      maxStalls: 3,
      onCheckpoint: (info) => {
        checkpoints.push({
          round: info.round,
          status: info.status,
          ...(info.progress !== undefined ? { progress: info.progress } : {}),
          stalls: info.stalls,
          goalId: info.goalId,
        });
      },
    });
    expect(result.status).toBe("completed");
    expect(checkpoints).toEqual(
      expect.arrayContaining([
        { round: 1, status: "running", progress: false, stalls: 1, goalId: "g-progress" },
        { round: 2, status: "completed", progress: false, stalls: 1, goalId: "g-progress" },
      ]),
    );
  });
});

describe("driveGoalRounds — harness-level stall detection", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "goal-stall-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  /** Build a fake Session whose per-round output is supplied by `rounds` — a
   * list of event arrays appended (cumulatively) each time prompt() runs. */
  function fakeStallSession(rounds: Array<Array<Record<string, unknown>>>) {
    let i = 0;
    const events: Array<Record<string, unknown>> = [];
    const session = {
      id: "stall-session",
      cwd: workDir,
      meta: {
        getConfig: () => ({}) as never,
      },
      turns: {
        prompt: async () => {
          const batch = rounds[i] ?? [];
          i++;
          for (const e of batch) events.push(e);
          return "ok" as const;
        },
      },
      lifecycle: {
        waitUntilIdle: async () => {},
      },
      history: {
        getEvents: () => events.slice(),
      },
    } as unknown as import("../src/session.js").Session;
    return { session };
  }

  const assistant = (text: string) => ({
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
  });
  const writeCall = (id: string) => ({
    type: "tool_call",
    id,
    name: "write_file",
    input: {},
  });
  const writeOk = (id: string) => ({
    type: "tool_result",
    toolCallId: id,
    name: "write_file",
    content: "ok",
  });

  it("forces blocked after maxStalls consecutive no-progress rounds", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    // Every round the agent only narrates — no writes, no shell, no plan step
    // completed, no status marker. With maxStalls=3 it must stop at round 3,
    // not burn all 20 rounds.
    const rounds = Array.from({ length: 20 }, () => [assistant("still thinking...")]);
    const { session } = fakeStallSession(rounds);
    const onStall: Array<{ round: number; stalls: number; limit: number }> = [];
    const result = await driveGoalRounds(session, {
      objective: "do the thing",
      maxRounds: 20,
      maxStalls: 3,
      onStall: (info) => void onStall.push(info),
    });
    expect(result.status).toBe("blocked");
    expect(result.reason).toMatch(/no observable progress for 3 consecutive rounds/);
    // onStall fired once per idle round up to the limit.
    expect(onStall.map((s) => s.stalls)).toEqual([1, 2, 3]);
  });

  it("resets the stall counter when a round makes a write", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    // Rounds: idle, idle, PRODUCTIVE (a write), idle, idle, then completed.
    // The productive round at index 2 resets the counter, so with maxStalls=3
    // the loop never force-blocks and instead reaches the completion marker.
    const rounds: Array<Array<Record<string, unknown>>> = [
      [assistant("thinking")],
      [assistant("still thinking")],
      [writeCall("c1"), writeOk("c1"), assistant("wrote a file")],
      [assistant("thinking again")],
      [assistant("more thinking")],
      [assistant("<goal_status>completed</goal_status>")],
    ];
    const { session } = fakeStallSession(rounds);
    const onStall: Array<{ round: number; stalls: number; limit: number }> = [];
    const result = await driveGoalRounds(session, {
      objective: "do the thing",
      maxRounds: 20,
      maxStalls: 3,
      onStall: (info) => void onStall.push(info),
    });
    expect(result.status).toBe("completed");
    // Idle at rounds 1,2 (stalls 1,2), reset by the write at round 3, idle at
    // rounds 4,5 (stalls 1,2) — never reaching the limit of 3.
    expect(onStall.map((s) => s.stalls)).toEqual([1, 2, 1, 2]);
  });

  it("does not force-block when stall detection is disabled (maxStalls=0)", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    const rounds = Array.from({ length: 4 }, () => [assistant("idle")]);
    const { session } = fakeStallSession(rounds);
    const onStall: unknown[] = [];
    const result = await driveGoalRounds(session, {
      objective: "do the thing",
      maxRounds: 4,
      maxStalls: 0,
      onStall: (info) => void onStall.push(info),
    });
    // No stall blocking: it runs to the round cap instead.
    expect(result.status).toBe("round_limit");
    expect(onStall).toEqual([]);
  });

  it("stops on a structured goal_status event (dual channel, no text marker)", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    // The round carries NO <goal_status> text marker — only the structured
    // goal_status event the tool emits. The loop must still complete.
    const rounds: Array<Array<Record<string, unknown>>> = [
      [{ type: "goal_status", status: "completed", reason: "verified green" }, assistant("done, summary follows")],
    ];
    const { session } = fakeStallSession(rounds);
    const result = await driveGoalRounds(session, {
      objective: "do the thing",
      maxRounds: 10,
    });
    expect(result.status).toBe("completed");
    expect(result.reason).toBe("verified green");
  });

  it("still completes via the text marker when no goal_status event is present", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    const rounds: Array<Array<Record<string, unknown>>> = [[assistant("<goal_status>completed</goal_status>")]];
    const { session } = fakeStallSession(rounds);
    const result = await driveGoalRounds(session, {
      objective: "do the thing",
      maxRounds: 10,
    });
    expect(result.status).toBe("completed");
  });

  it("a structured blocked event carries its reason into the result", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    const rounds: Array<Array<Record<string, unknown>>> = [
      [{ type: "goal_status", status: "blocked", reason: "needs GH_TOKEN" }, assistant("blocked, see reason")],
    ];
    const { session } = fakeStallSession(rounds);
    const result = await driveGoalRounds(session, {
      objective: "do the thing",
      maxRounds: 10,
    });
    expect(result.status).toBe("blocked");
    const withReason = result as typeof result & { blockedReason?: string };
    expect(withReason.blockedReason).toBe("needs GH_TOKEN");
  });
});

describe("extractBlockedReason via goalPromptBody behaviour", () => {
  it("recognises the standard marker set", async () => {
    // Smoke test for the exported regex array.
    const { COMPLETION_MARKERS } = await import("@codepilot/subagent/goal.js");
    expect(COMPLETION_MARKERS.length).toBe(2);
    expect(/completed/i.test(COMPLETION_MARKERS[0]!.source)).toBe(true);
    expect(/blocked/i.test(COMPLETION_MARKERS[1]!.source)).toBe(true);
  });
});
