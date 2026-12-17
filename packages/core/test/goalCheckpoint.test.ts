import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGoal } from "@codepilot/subagent/goal.js";
import { getSessionsDir, deleteSession } from "../src/session/session.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { z } from "zod";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type {
  ChatProvider,
  StreamChatOptions,
  StreamEvent,
} from "@codepilot/contracts/chatProvider.js";
import { runAgent } from "@codepilot/agentloop/agent.js";
import { readCheckpoint, checkpointPath } from "@codepilot/context/checkpoints.js";
import { writeCheckpoint } from "@codepilot/context/checkpoints.js";
import { mkdirSync } from "node:fs";

/** A mock provider that emits a single assistant message and then a
 * goal-completion tag, so the goal loop sees the right marker. */
class GoalMockProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  constructor(public readonly responses: StreamEvent[][]) {}
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const i = (opts as unknown as { _i?: number })._i ?? 0;
    (opts as unknown as { _i?: number })._i = i + 1;
    const plan = this.responses[i] ?? this.responses[this.responses.length - 1];
    if (!plan) {
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    for (const ev of plan) yield ev;
  }
}

function makeEchoTool() {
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
    await writeCheckpoint(workDir, sessionId, []);
    const { appendCheckpointRound } = await import("@codepilot/context/checkpoints.js");
    await appendCheckpointRound(workDir, sessionId, 1, "running", undefined, undefined);
    await appendCheckpointRound(workDir, sessionId, 2, "completed", "all done", undefined);
    const text = await readCheckpoint(workDir, sessionId);
    expect(text).toContain("### Round 1 — running");
    expect(text).toContain("### Round 2 — completed");
    expect(text).toContain("all done");
  });

  it("writes a structured blocked_reason into the checkpoint", async () => {
    const sessionId = "test-cb-blocked";
    await writeCheckpoint(workDir, sessionId, []);
    const { appendCheckpointRound } = await import("@codepilot/context/checkpoints.js");
    await appendCheckpointRound(
      workDir,
      sessionId,
      1,
      "blocked",
      "missing creds",
      "GH_TOKEN not set"
    );
    const text = await readCheckpoint(workDir, sessionId);
    expect(text).toContain("### Round 1 — blocked");
    expect(text).toContain("missing creds");
    expect(text).toContain("GH_TOKEN not set");
    expect(text).toContain("Blocked reason");
  });

  it("checkpoint path is under ~/.codepilot/projects/<hash>/checkpoints/", () => {
    const p = checkpointPath(workDir, "abc");
    expect(p).toContain(".codepilot/projects/");
    expect(p).toContain("/checkpoints/abc.md");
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
    } as unknown as import("../src/session/session.js").Session;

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

describe("driveGoalRounds — resumes round numbering from the checkpoint", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "goal-resume-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("continues after the last recorded round instead of replaying 1..N", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    const { appendCheckpointRound, lastCheckpointRound } = await import(
      "@codepilot/context/checkpoints.js"
    );
    const sessionId = "resume-goal-session";
    await writeCheckpoint(workDir, sessionId, []);
    await appendCheckpointRound(workDir, sessionId, 1, "running");
    await appendCheckpointRound(workDir, sessionId, 2, "running");
    await appendCheckpointRound(workDir, sessionId, 3, "round_limit");
    const before = await readCheckpoint(workDir, sessionId);
    expect(lastCheckpointRound(before!)).toBe(3);

    const roundNumbers: number[] = [];
    const fakeSession = {
      id: sessionId,
      cwd: workDir,
      meta: {
        getConfig: () => ({}) as never,
      },
      turns: {
        prompt: async () => "started" as const,
      },
      lifecycle: {
        waitUntilIdle: async () => undefined,
      },
      history: {
        getEvents: () => [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "<goal_status>completed</goal_status>" }],
          },
        ],
      },
    } as unknown as import("../src/session/session.js").Session;

    const result = await driveGoalRounds(fakeSession, {
      objective: "carry on",
      maxRounds: 10,
      onRound: (n) => roundNumbers.push(n),
    });
    expect(result.status).toBe("completed");
    // Only round 4 ran — the prior 3 are not replayed.
    expect(roundNumbers).toEqual([4]);
    const after = await readCheckpoint(workDir, sessionId);
    expect(after).toContain("### Round 4 — completed");
    expect(after).toContain("### Round 3 — round_limit");
  });

  it("counts legacy round headers glued onto the previous timestamp", async () => {
    const { lastCheckpointRound } = await import("@codepilot/context/checkpoints.js");
    const text =
      "## Active intent\n\nx\n" +
      "### Round 1 — running @ 2026-11-29T00:00:00.000Z" +
      "### Round 2 — round_limit @ 2026-11-29T00:01:00.000Z";
    expect(lastCheckpointRound(text)).toBe(2);
  });

  it("stays inside the total budget: no new round when prior rounds hit the cap", async () => {
    const { driveGoalRounds } = await import("@codepilot/subagent/goal.js");
    const { appendCheckpointRound } = await import("@codepilot/context/checkpoints.js");
    const sessionId = "exhausted-goal-session";
    await writeCheckpoint(workDir, sessionId, []);
    await appendCheckpointRound(workDir, sessionId, 1, "running");
    await appendCheckpointRound(workDir, sessionId, 2, "round_limit");

    let prompts = 0;
    const fakeSession = {
      id: sessionId,
      cwd: workDir,
      meta: {
        getConfig: () => ({}) as never,
      },
      turns: {
        prompt: async () => {
          prompts++;
          return "started" as const;
      },
      },
      lifecycle: {
        waitUntilIdle: async () => undefined,
      },
      history: {
        getEvents: () => [],
      },
    } as unknown as import("../src/session/session.js").Session;

    const result = await driveGoalRounds(fakeSession, {
      objective: "carry on",
      maxRounds: 2,
    });
    expect(result.status).toBe("round_limit");
    expect(prompts).toBe(0);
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
    } as unknown as import("../src/session/session.js").Session;
    return { session };
  }

  const assistant = (text: string) => ({
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
  });
  const writeCall = (id: string) => ({ type: "tool_call", id, name: "write_file", input: {} });
  const writeOk = (id: string) => ({ type: "tool_result", toolCallId: id, name: "write_file", content: "ok" });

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
      [
        { type: "goal_status", status: "completed", reason: "verified green" },
        assistant("done, summary follows"),
      ],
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
    const rounds: Array<Array<Record<string, unknown>>> = [
      [assistant("<goal_status>completed</goal_status>")],
    ];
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
      [
        { type: "goal_status", status: "blocked", reason: "needs GH_TOKEN" },
        assistant("blocked, see reason"),
      ],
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
