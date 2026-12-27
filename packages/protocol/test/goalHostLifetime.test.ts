// Process-lifetime goal driver: active and pending goals survive client
// disconnect/reconnect, and a daemon boot recovery either resumes unfinished
// goals under their original goalId/round/stall counters or explicitly seals
// them as terminated.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event } from "@codepilot/contracts/events.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../src/server/context.js";
import { getGoalDriver, liveSessions, queueSessionGoal, recoverUnfinishedGoalsOnBoot, registerSession, releaseSession } from "../src/server/liveSessions.js";

const dirs: string[] = [];

afterEach(async () => {
  for (const [id, entry] of [...liveSessions]) {
    entry.relay?.();
    liveSessions.delete(id);
    getGoalDriver().discard(id);
    await entry.session.lifecycle.dispose().catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-goal-host-"));
  dirs.push(d);
  return d;
}

function fakeCtx() {
  const notifications: Array<{ method: string; params: unknown }> = [];
  const ctx = {
    peer: {
      notify: vi.fn(async (method: string, params: unknown) => {
        notifications.push({ method, params });
      }),
    },
    sessions: new Map(),
    sessionSubs: new Map(),
    defaultPermissionMode: "ask",
  } as unknown as ServerContext;
  return { ctx, notifications };
}

interface FakeGoalSessionOpts {
  id: string;
  cwd: string;
  events?: Event[];
  busy?: boolean;
  prompt?: (args: { text: string; events: Event[]; session: FakeGoalSession }) => Promise<unknown>;
  waitUntilIdle?: (session: FakeGoalSession) => Promise<void>;
}

interface FakeGoalSession {
  id: string;
  cwd: string;
  events: Event[];
  promptTexts: string[];
  disposeCount: () => number;
  setBusy: (v: boolean) => void;
  subscribe(listener: (e: Event) => void): () => void;
  notify(e: Event): void;
  turns: {
    isBusy(): boolean;
    prompt(text: string, images?: unknown, files?: unknown, opts?: { delivery?: string }): Promise<unknown>;
  };
  lifecycle: { waitUntilIdle(): Promise<void>; dispose(): Promise<void> };
  history: { getEvents(): Event[]; getHistory(): Event[] };
  meta: { getConfig(): Record<string, never> };
  introspection: {
    emitGoalProgress(info: Record<string, unknown>): Promise<void>;
  };
}

function makeGoalSession(opts: FakeGoalSessionOpts): FakeGoalSession {
  const events: Event[] = opts.events ? [...opts.events] : [];
  const listeners = new Set<(e: Event) => void>();
  const promptTexts: string[] = [];
  let busy = opts.busy ?? false;
  let disposes = 0;
  const session: FakeGoalSession = {
    id: opts.id,
    cwd: opts.cwd,
    events,
    promptTexts,
    disposeCount: () => disposes,
    setBusy: (v) => {
      busy = v;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: (e) => {
      for (const l of [...listeners]) l(e);
    },
    turns: {
      isBusy: () => busy,
      prompt: async (text) => {
        promptTexts.push(text);
        if (opts.prompt) return await opts.prompt({ text, events, session });
        events.push({
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "<goal_status>completed</goal_status>" }],
        } as Event);
        return "started";
      },
    },
    lifecycle: {
      waitUntilIdle: async () => {
        if (opts.waitUntilIdle) await opts.waitUntilIdle(session);
      },
      dispose: async () => {
        disposes++;
        listeners.clear();
      },
    },
    history: {
      getEvents: () => events.slice(),
      getHistory: () => events.slice(),
    },
    meta: { getConfig: () => ({}) },
    introspection: {
      emitGoalProgress: async (info) => {
        const ev = { type: "goal_progress", ...info } as Event;
        events.push(ev);
        for (const l of [...listeners]) l(ev);
      },
    },
  };
  return session;
}

async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("process-lifetime goal driver", () => {
  it("an active goal survives client disconnect and continues for the reconnected client", async () => {
    const cwd = tempDir();
    const id = `goal_disconnect_${Date.now()}`;
    let releaseIdle: () => void = () => {};
    let promptStartedResolve: () => void = () => {};
    const promptStarted = new Promise<void>((res) => {
      promptStartedResolve = res;
    });
    const idleGate = new Promise<void>((res) => {
      releaseIdle = res;
    });
    const session = makeGoalSession({
      id,
      cwd,
      prompt: async () => {
        promptStartedResolve();
        return "queued";
      },
      waitUntilIdle: async (s) => {
        await idleGate;
        s.events.push({
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "<goal_status>completed</goal_status>" }],
        } as Event);
      },
    });

    const a = fakeCtx();
    registerSession(a.ctx, session as never);
    const accepted = queueSessionGoal(a.ctx, session as never, { objective: "stay alive", maxRounds: 3 });
    expect(accepted).toEqual({ accepted: true, running: true });
    await promptStarted;
    expect(getGoalDriver().isActive(id)).toBe(true);

    // Disconnect the only client. The busy/goal guard keeps the live session
    // and the driver guard alive instead of disposing or discarding them.
    await releaseSession(a.ctx, id);
    expect(session.disposeCount()).toBe(0);
    expect(liveSessions.has(id)).toBe(true);
    expect(getGoalDriver().isActive(id)).toBe(true);

    // Reconnect while the goal is still active: the new holder receives the
    // terminal structured progress event on the shared relay.
    const b = fakeCtx();
    registerSession(b.ctx, session as never);
    releaseIdle();
    await waitFor(() => session.events.some((e) => e.type === "goal_progress" && e.status === "completed"));
    await waitFor(() => !getGoalDriver().isActive(id));
    const completed = session.events.find((e) => e.type === "goal_progress" && e.status === "completed") as
      | Extract<Event, { type: "goal_progress" }>
      | undefined;
    expect(completed).toMatchObject({
      goalId: expect.stringMatching(/^goal_/),
      objective: "stay alive",
      maxRounds: 3,
      status: "completed",
    });
    expect(
      b.notifications.some((n) => {
        const params = n.params as { event?: { type?: string; status?: string } } | undefined;
        return n.method === "event" && params?.event?.type === "goal_progress" && params.event.status === "completed";
      }),
    ).toBe(true);

    await releaseSession(b.ctx, id);
    expect(session.disposeCount()).toBe(1);
  });

  it("a pending goal queued while busy survives disconnect until the session goes idle", async () => {
    const cwd = tempDir();
    const id = `goal_pending_${Date.now()}`;
    const session = makeGoalSession({ id, cwd, busy: true });
    const a = fakeCtx();
    registerSession(a.ctx, session as never);
    const accepted = queueSessionGoal(a.ctx, session as never, { objective: "queued work", maxRounds: 2 });
    expect(accepted).toEqual({ accepted: true, running: false });
    expect(getGoalDriver().hasPending(id)).toBe(true);

    await releaseSession(a.ctx, id);
    expect(getGoalDriver().hasPending(id)).toBe(true);
    expect(liveSessions.has(id)).toBe(true);

    const b = fakeCtx();
    registerSession(b.ctx, session as never);
    session.setBusy(false);
    session.notify({ type: "status", status: "idle" } as Event);
    await waitFor(() => session.events.some((e) => e.type === "goal_progress" && e.status === "completed"));
    await waitFor(() => !getGoalDriver().isActive(id) && !getGoalDriver().hasPending(id));
    expect(session.promptTexts).toHaveLength(1);
    await releaseSession(b.ctx, id);
  });

  it("a second goal queued while the first is active starts fresh at round 1 with a new goalId", async () => {
    const cwd = tempDir();
    const id = `goal_second_${Date.now()}`;
    let firstStartedResolve: () => void = () => {};
    const firstStarted = new Promise<void>((res) => {
      firstStartedResolve = res;
    });
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((res) => {
      releaseFirst = res;
    });
    let calls = 0;
    const session = makeGoalSession({
      id,
      cwd,
      prompt: async ({ events }) => {
        calls++;
        if (calls === 1) {
          firstStartedResolve();
          return "queued";
        }
        events.push({
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "<goal_status>completed</goal_status>" }],
        } as Event);
        return "started";
      },
      waitUntilIdle: async (s) => {
        await firstGate;
        s.events.push({
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "<goal_status>completed</goal_status>" }],
        } as Event);
      },
    });
    const a = fakeCtx();
    registerSession(a.ctx, session as never);
    queueSessionGoal(a.ctx, session as never, { objective: "first", maxRounds: 4 });
    await firstStarted;
    const firstId = getGoalDriver().activeGoalId(id);
    expect(firstId).toMatch(/^goal_/);
    const accepted = queueSessionGoal(a.ctx, session as never, { objective: "second", maxRounds: 2 });
    expect(accepted).toEqual({ accepted: true, running: true });
    const secondPendingId = getGoalDriver().pendingGoalId(id);
    expect(secondPendingId).toBeDefined();
    expect(secondPendingId).not.toBe(firstId);

    releaseFirst();
    await waitFor(() => session.events.some((e) => e.type === "goal_progress" && e.goalId === secondPendingId && e.status === "completed"));
    expect(session.promptTexts).toHaveLength(2);
    expect(session.promptTexts[1]).toContain("This is round 1 of the goal loop");
    const secondDone = session.events.find((e) => e.type === "goal_progress" && e.goalId === secondPendingId && e.status === "completed") as
      | Extract<Event, { type: "goal_progress" }>
      | undefined;
    expect(secondDone).toMatchObject({ goalId: secondPendingId, objective: "second", round: 1, status: "completed" });
    await releaseSession(a.ctx, id);
  });

  it("boot recovery resumes an unfinished goal from its persisted round and stall counters", async () => {
    const cwd = tempDir();
    const id = `goal_resume_${Date.now()}`;
    const persisted: Event[] = [
      {
        type: "goal_progress",
        goalId: "g-resume",
        objective: "finish after restart",
        round: 2,
        status: "running",
        maxRounds: 6,
        maxStalls: 3,
        stalls: 1,
      } as Event,
    ];
    const session = makeGoalSession({ id, cwd, events: persisted });
    const summary = await recoverUnfinishedGoalsOnBoot({
      listSessions: () => [{ id, cwd }],
      readEvents: () => persisted,
      loadSession: () => session as never,
    });
    expect(summary.resumed).toEqual([id]);
    expect(summary.terminated).toEqual([]);
    await waitFor(() => session.events.some((e) => e.type === "goal_progress" && e.status === "completed" && e.round === 3));
    expect(session.promptTexts[0]).toContain("Round 3 reminder");
    const terminal = session.events.find((e) => e.type === "goal_progress" && e.status === "completed") as
      | Extract<Event, { type: "goal_progress" }>
      | undefined;
    expect(terminal).toMatchObject({ goalId: "g-resume", objective: "finish after restart", round: 3, status: "completed" });
    // The unattended holder-less registration reaps itself after goal completion.
    await waitFor(() => !liveSessions.has(id));
    expect(session.disposeCount()).toBe(1);
  });

  it("boot recovery persists an explicit terminated state when resumption is declined", async () => {
    const cwd = tempDir();
    const id = `goal_terminate_${Date.now()}`;
    const persisted: Event[] = [
      {
        type: "goal_progress",
        goalId: "g-term",
        objective: "cannot resume",
        round: 2,
        status: "running",
        maxRounds: 5,
        maxStalls: 3,
        stalls: 2,
      } as Event,
    ];
    const session = makeGoalSession({ id, cwd, events: persisted });
    const summary = await recoverUnfinishedGoalsOnBoot({
      listSessions: () => [{ id, cwd }],
      readEvents: () => persisted,
      loadSession: () => session as never,
      canResume: () => false,
    });
    expect(summary.terminated).toEqual([id]);
    expect(summary.resumed).toEqual([]);
    const terminal = session.events.at(-1) as Extract<Event, { type: "goal_progress" }> | undefined;
    expect(terminal).toMatchObject({
      type: "goal_progress",
      goalId: "g-term",
      objective: "cannot resume",
      round: 2,
      status: "blocked",
      stalls: 2,
    });
    expect(terminal?.reason).toMatch(/terminated/i);
    expect(terminal?.blockedReason).toMatch(/terminated/i);
    await waitFor(() => !liveSessions.has(id));
  });

  it("boot recovery isolates concurrent unfinished goals across sessions", async () => {
    const cwd = tempDir();
    const stamp = Date.now();
    const idA = `goal_concurrent_a_${stamp}`;
    const idB = `goal_concurrent_b_${stamp}`;
    const eventsA: Event[] = [{ type: "goal_progress", goalId: "g-a", objective: "A", round: 4, status: "running", stalls: 2, maxRounds: 8 } as Event];
    const eventsB: Event[] = [{ type: "goal_progress", goalId: "g-b", objective: "B", round: 1, status: "running", stalls: 0, maxRounds: 3 } as Event];
    const sessionA = makeGoalSession({ id: idA, cwd, events: eventsA });
    const sessionB = makeGoalSession({ id: idB, cwd, events: eventsB });
    const summary = await recoverUnfinishedGoalsOnBoot({
      listSessions: () => [
        { id: idA, cwd },
        { id: idB, cwd },
      ],
      readEvents: (sessionId) => (sessionId === idA ? eventsA : eventsB),
      loadSession: (candidate) => (candidate.id === idA ? (sessionA as never) : (sessionB as never)),
    });
    expect(summary.resumed.sort()).toEqual([idA, idB].sort());
    await waitFor(() => sessionA.events.some((e) => e.type === "goal_progress" && e.status === "completed"));
    await waitFor(() => sessionB.events.some((e) => e.type === "goal_progress" && e.status === "completed"));
    expect(sessionA.promptTexts[0]).toContain("Round 5 reminder");
    expect(sessionB.promptTexts[0]).toContain("Round 2 reminder");
    const doneA = sessionA.events.find((e) => e.type === "goal_progress" && e.status === "completed") as Extract<Event, { type: "goal_progress" }> | undefined;
    const doneB = sessionB.events.find((e) => e.type === "goal_progress" && e.status === "completed") as Extract<Event, { type: "goal_progress" }> | undefined;
    expect(doneA).toMatchObject({ goalId: "g-a", round: 5, status: "completed" });
    expect(doneB).toMatchObject({ goalId: "g-b", round: 2, status: "completed" });
    await waitFor(() => !liveSessions.has(idA) && !liveSessions.has(idB));
  });
});
