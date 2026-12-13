import { describe, expect, it, vi, beforeEach } from "vitest";

const driveMock = vi.hoisted(() => vi.fn());
vi.mock("@codepilot/subagent/goal.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@codepilot/subagent/goal.js")>();
  return { ...orig, driveGoalRounds: driveMock };
});

import { GoalLoopDriver } from "@codepilot/subagent/goalLoopDriver.js";

function fakeSession(id = "s1") {
  const emitted: unknown[] = [];
  const session = {
    id,
    cwd: "/tmp/x",
    turns: {
      isBusy: () => false,
      prompt: vi.fn(async () => "done"),
    },
    lifecycle: {
      waitUntilIdle: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
    },
    history: { getEvents: () => [] },
    meta: { getConfig: () => ({}) },
    introspection: {
      emitGoalProgress: vi.fn((info: unknown) => emitted.push(info)),
    },
  };
  return { session, emitted };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("GoalLoopDriver", () => {
  beforeEach(() => {
    driveMock.mockReset();
    driveMock.mockResolvedValue({ status: "completed", reason: "done" });
  });

  it("record stores the objective without starting rounds", () => {
    const d = new GoalLoopDriver();
    expect(d.record("s1", { objective: "ship it" })).toBe(true);
    expect(d.hasPending("s1")).toBe(true);
    expect(driveMock).not.toHaveBeenCalled();
  });

  it("maybeStart consumes the pending objective and drives rounds", async () => {
    const d = new GoalLoopDriver();
    const { session } = fakeSession();
    d.record("s1", { objective: "ship it", maxRounds: 4 });
    d.maybeStart(session as never);
    expect(d.hasPending("s1")).toBe(false);
    expect(d.isActive("s1")).toBe(true);
    expect(driveMock).toHaveBeenCalledTimes(1);
    expect(driveMock.mock.calls[0]![1]).toMatchObject({ objective: "ship it", maxRounds: 4 });
    await flush();
    expect(d.isActive("s1")).toBe(false);
  });

  it("re-entry guard: a second maybeStart while driving does not double-drive", async () => {
    let release: (v: unknown) => void = () => {};
    driveMock.mockImplementation(
      () => new Promise((res) => { release = res; }),
    );
    const d = new GoalLoopDriver();
    const { session } = fakeSession();
    d.record("s1", { objective: "a" });
    d.maybeStart(session as never);
    d.record("s1", { objective: "b" });
    d.maybeStart(session as never);
    expect(driveMock).toHaveBeenCalledTimes(1);
    release({ status: "completed" });
    await flush();
    expect(d.isActive("s1")).toBe(false);
    expect(d.hasPending("s1")).toBe(true);
  });

  it("maybeStart without a pending objective is a no-op", () => {
    const d = new GoalLoopDriver();
    const { session } = fakeSession();
    d.maybeStart(session as never);
    expect(driveMock).not.toHaveBeenCalled();
  });

  it("queue starts immediately when the session is idle", async () => {
    const d = new GoalLoopDriver();
    const { session } = fakeSession();
    const r = d.queue(session as never, { objective: "now" });
    expect(r).toEqual({ accepted: true, running: true });
    expect(driveMock).toHaveBeenCalledTimes(1);
    await flush();
  });

  it("queue defers when the session is busy", () => {
    const d = new GoalLoopDriver();
    const { session } = fakeSession();
    session.turns.isBusy = () => true;
    const r = d.queue(session as never, { objective: "later" });
    expect(r).toEqual({ accepted: true, running: false });
    expect(driveMock).not.toHaveBeenCalled();
    expect(d.hasPending("s1")).toBe(true);
  });

  it("queue while a loop is active replaces the pending objective", async () => {
    let release: (v: unknown) => void = () => {};
    driveMock.mockImplementation(
      () => new Promise((res) => { release = res; }),
    );
    const d = new GoalLoopDriver();
    const { session } = fakeSession();
    d.queue(session as never, { objective: "first" });
    const r = d.queue(session as never, { objective: "second" });
    expect(r).toEqual({ accepted: true, running: true });
    expect(driveMock).toHaveBeenCalledTimes(1);
    release({ status: "completed" });
    await flush();
    d.maybeStart(session as never);
    expect(driveMock).toHaveBeenCalledTimes(2);
    expect(driveMock.mock.calls[1]![1]).toMatchObject({ objective: "second" });
    await flush();
  });

  it("hooks observe acceptance, completion, and failure", async () => {
    const events: string[] = [];
    const d = new GoalLoopDriver({
      onAccepted: (sid, obj) => events.push(`accepted:${sid}:${obj}`),
      onComplete: (sid, r) => events.push(`complete:${sid}:${r.status}`),
      onError: (sid, msg) => events.push(`error:${sid}:${msg}`),
    });
    const { session } = fakeSession();
    d.record("s1", { objective: "x" });
    d.maybeStart(session as never);
    await flush();
    expect(events).toEqual(["accepted:s1:x", "complete:s1:completed"]);

    driveMock.mockRejectedValueOnce(new Error("boom"));
    d.record("s1", { objective: "y" });
    d.maybeStart(session as never);
    await flush();
    expect(events[events.length - 1]).toBe("error:s1:boom");
    expect(d.isActive("s1")).toBe(false);
  });

  it("checkpoint progress is emitted through the session event channel", async () => {
    const d = new GoalLoopDriver();
    const { session } = fakeSession();
    driveMock.mockImplementation(async (_s: unknown, opts: { onCheckpoint?: (i: unknown) => void }) => {
      opts.onCheckpoint?.({ round: 1, status: "running", reason: undefined, blockedReason: undefined });
      return { status: "completed" };
    });
    d.record("s1", { objective: "x", maxRounds: 7 });
    d.maybeStart(session as never);
    await flush();
    expect(session.introspection.emitGoalProgress).toHaveBeenCalledWith(
      expect.objectContaining({ round: 1, status: "running", maxRounds: 7 }),
    );
  });

  it("driver without hooks never throws on completion or error", async () => {
    const d = new GoalLoopDriver();
    const { session } = fakeSession();
    d.record("s1", { objective: "x" });
    d.maybeStart(session as never);
    await flush();
    driveMock.mockRejectedValueOnce(new Error("boom"));
    d.record("s1", { objective: "x" });
    d.maybeStart(session as never);
    await flush();
    expect(d.isActive("s1")).toBe(false);
  });
});
