// schedule tool: creation validation, duration/time parsing, lifecycle
// actions, and end-to-end delivery through the scheduler tick.

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { rmSync, writeFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scheduleTool, parseDurationMs, parseAtToRunAt } from "../src/schedule.js";
import { listScheduledTasks, removeScheduledTask, schedulerTick, type ScheduledTask } from "@codepilot/workspace/scheduledTasks.js";

const STORE = join(homedir(), ".codepilot", "scheduled-tasks.json");

// HOME is redirected to a temp dir by the suite setup; the store module
// creates its directory lazily on save. Clearing through the module API is
// enough isolation, matching the scheduler engine's own test.
beforeEach(async () => {
  for (const t of await listScheduledTasks()) await removeScheduledTask(t.id);
  rmSync(STORE, { force: true });
});
afterEach(async () => {
  for (const t of await listScheduledTasks()) await removeScheduledTask(t.id);
});

const ctx = { cwd: "/tmp/proj", sessionId: "sess-test-1" } as never;

describe("parseDurationMs", () => {
  it("parses simple and composite durations", () => {
    expect(parseDurationMs("90 seconds")).toBe(90_000);
    expect(parseDurationMs("5 minutes")).toBe(300_000);
    expect(parseDurationMs("2 hours")).toBe(7_200_000);
    expect(parseDurationMs("1 day")).toBe(86_400_000);
    expect(parseDurationMs("1 hour 30 minutes")).toBe(5_400_000);
    expect(parseDurationMs("10m")).toBe(600_000);
  });
  it("rejects garbage", () => {
    expect(parseDurationMs("soon")).toBeNull();
    expect(parseDurationMs("10 minutes-ish")).toBeNull();
    expect(parseDurationMs("")).toBeNull();
    expect(parseDurationMs("0 minutes")).toBeNull();
  });
});

describe("parseAtToRunAt", () => {
  const now = 1_700_000_000_000;
  it("classifies wall-clock, relative, and ISO times", () => {
    expect(parseAtToRunAt("09:30", now)).toBe("hhmm");
    expect(parseAtToRunAt("in 10 minutes", now)).toBe(now + 600_000);
    expect(parseAtToRunAt("2026-10-27T09:00:00Z", now)).toBe(Date.parse("2026-10-27T09:00:00Z"));
    expect(parseAtToRunAt("gibberish", now)).toBeNull();
  });
});

describe("schedule tool", () => {
  it("creates a relative once-task delivered back to the calling session", async () => {
    const r = await scheduleTool.execute(
      {
        action: "create",
        title: "check deploy",
        prompt: "Check the deploy status",
        kind: "once",
        at: "in 10 minutes",
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/Scheduled/);
    expect(r.content).toMatch(/this session/);
    const tasks = await listScheduledTasks();
    expect(tasks.length).toBe(1);
    expect(tasks[0]!.runAt).toBeGreaterThan(Date.now() + 500_000);
    expect(tasks[0]!.delivery).toEqual({ sessionId: "sess-test-1" });
    expect(tasks[0]!.cwd).toBe("/tmp/proj");
  });

  it("honest validation: malformed cron, bad timezone, missing fields", async () => {
    const bad1 = await scheduleTool.execute(
      {
        action: "create",
        title: "t",
        prompt: "p",
        kind: "cron",
        cron: "not a cron",
      },
      ctx,
    );
    expect(bad1.isError).toBeTruthy();
    expect(bad1.content).toMatch(/malformed cron/);
    const bad2 = await scheduleTool.execute(
      {
        action: "create",
        title: "t",
        prompt: "p",
        kind: "daily",
        at: "09:00",
        timezone: "Mars/Olympus",
      },
      ctx,
    );
    expect(bad2.isError).toBeTruthy();
    expect(bad2.content).toMatch(/unknown timezone/);
    const bad3 = await scheduleTool.execute({ action: "create", title: "t", prompt: "p", kind: "once" }, ctx);
    expect(bad3.content).toMatch(/needs at/);
    const bad4 = await scheduleTool.execute(
      {
        action: "create",
        title: "t",
        prompt: "p",
        kind: "interval",
        every: "junk",
      },
      ctx,
    );
    expect(bad4.content).toMatch(/unparseable duration/);
    expect((await listScheduledTasks()).length).toBe(0);
  });

  it("interval, cron, and weekly kinds persist with correct fields", async () => {
    await scheduleTool.execute(
      {
        action: "create",
        title: "poll",
        prompt: "p",
        kind: "interval",
        every: "30 minutes",
      },
      ctx,
    );
    await scheduleTool.execute(
      {
        action: "create",
        title: "cronjob",
        prompt: "p",
        kind: "cron",
        cron: "*/15 * * * *",
      },
      ctx,
    );
    await scheduleTool.execute(
      {
        action: "create",
        title: "weekly",
        prompt: "p",
        kind: "weekly",
        at: "08:00",
        daysOfWeek: [1, 3],
      },
      ctx,
    );
    const tasks = await listScheduledTasks();
    expect(tasks.length).toBe(3);
    expect(tasks[0]!.everyMinutes).toBe(30);
    expect(tasks[1]!.cron).toBe("*/15 * * * *");
    expect(tasks[2]!.daysOfWeek).toEqual([1, 3]);
  });

  it("list shows current time and tasks; pause/resume/remove work by id", async () => {
    await scheduleTool.execute(
      {
        action: "create",
        title: "reminder",
        prompt: "p",
        kind: "once",
        at: "in 1 hour",
      },
      ctx,
    );
    const list = await scheduleTool.execute({ action: "list" }, ctx);
    expect(list.content).toMatch(/Now: /);
    expect(list.content).toMatch(/reminder/);
    const id = (await listScheduledTasks())[0]!.id;
    const pause = await scheduleTool.execute({ action: "pause", id }, ctx);
    expect(pause.content).toMatch(/Paused/);
    expect((await listScheduledTasks())[0]!.paused).toBe(true);
    const resume = await scheduleTool.execute({ action: "resume", id }, ctx);
    expect(resume.content).toMatch(/Resumed/);
    expect((await listScheduledTasks())[0]!.paused).toBe(false);
    const missing = await scheduleTool.execute({ action: "remove", id: "nope" }, ctx);
    expect(missing.isError).toBeTruthy();
    await scheduleTool.execute({ action: "remove", id }, ctx);
    expect((await listScheduledTasks()).length).toBe(0);
  });

  it("end-to-end: a created once-task fires through schedulerTick with its prompt", async () => {
    await scheduleTool.execute(
      {
        action: "create",
        title: "fire me",
        prompt: "deploy check body",
        kind: "once",
        at: "in 1 second",
      },
      ctx,
    );
    // Push the run time into the past so the tick finds it due.
    const store = JSON.parse(readFileSync(STORE, "utf-8")) as {
      tasks: ScheduledTask[];
    };
    store.tasks[0]!.runAt = Date.now() - 1;
    writeFileSync(STORE, JSON.stringify(store), "utf-8");
    const fired: ScheduledTask[] = [];
    const ran = await schedulerTick({
      isIdle: true,
      idleForMs: 60_000,
      run: async (task) => {
        fired.push(task);
        return { ok: true };
      },
    });
    expect(ran.length).toBe(1);
    expect(fired[0]!.prompt).toBe("deploy check body");
    expect(fired[0]!.delivery).toEqual({ sessionId: "sess-test-1" });
    const after = await listScheduledTasks();
    expect(after[0]!.enabled).toBe(false); // once auto-disables
    expect(after[0]!.lastStatus).toBe("ok");
    expect(after[0]!.runCount).toBe(1);
  });

  it("expiry via endsAt duration is honored", async () => {
    const r = await scheduleTool.execute(
      {
        action: "create",
        title: "expiring",
        prompt: "p",
        kind: "interval",
        every: "10 minutes",
        endsAt: "in 2 days",
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const t = (await listScheduledTasks())[0]!;
    expect(t.endsAt).toBeGreaterThan(Date.now() + 86_000_000);
  });
});
