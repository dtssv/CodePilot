// Scheduler: cron / weekly parsing + timezone-aware tick matching, plus the
// delivery / pause / endsAt lifecycle. Pure parsers are tested directly; tick
// behaviour is driven through the real store (HOME is redirected in setup, so
// the store lands under the temp home).

import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addScheduledTask,
  calendarFieldsIn,
  cronMatches,
  hasPendingScheduledTasks,
  listScheduledTasks,
  parseCron,
  parseCronField,
  removeScheduledTask,
  schedulerTick,
  updateScheduledTask,
} from "../src/scheduledTasks.js";

const STORE = join(homedir(), ".codepilot", "scheduled-tasks.json");
const STORE_LOCK = join(homedir(), ".codepilot", "scheduled-tasks.lock");

async function clearStore(): Promise<void> {
  for (const t of await listScheduledTasks()) await removeScheduledTask(t.id);
  rmSync(STORE, { force: true });
  rmSync(STORE_LOCK, { recursive: true, force: true });
}

describe("parseCronField", () => {
  it("parses wildcard, number, range, step, and list", () => {
    expect([...(parseCronField("*", 0, 5) ?? [])]).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...(parseCronField("3", 0, 59) ?? [])]).toEqual([3]);
    expect([...(parseCronField("1-3", 0, 59) ?? [])]).toEqual([1, 2, 3]);
    expect([...(parseCronField("0-10/5", 0, 59) ?? [])]).toEqual([0, 5, 10]);
    expect([...(parseCronField("1,3,5", 0, 59) ?? [])]).toEqual([1, 3, 5]);
  });
  it("rejects out-of-range and malformed fields", () => {
    expect(parseCronField("99", 0, 59)).toBeNull();
    expect(parseCronField("5-1", 0, 59)).toBeNull();
    expect(parseCronField("abc", 0, 59)).toBeNull();
    expect(parseCronField("*/0", 0, 59)).toBeNull();
  });
});

describe("parseCron", () => {
  it("parses a 5-field expression", () => {
    const p = parseCron("30 9 * * 1-5");
    expect(p).not.toBeNull();
    expect(p!.minute.has(30)).toBe(true);
    expect(p!.hour.has(9)).toBe(true);
    expect([...p!.dayOfWeek]).toEqual([1, 2, 3, 4, 5]);
  });
  it("normalizes day-of-week 7 to 0 (Sunday)", () => {
    const p = parseCron("0 0 * * 7");
    expect(p!.dayOfWeek.has(0)).toBe(true);
  });
  it("rejects a wrong field count", () => {
    expect(parseCron("1 2 3")).toBeNull();
    expect(parseCron("1 2 3 4 5 6")).toBeNull();
  });
});

describe("cronMatches", () => {
  const cal = (o: Partial<ReturnType<typeof calendarFieldsIn>>) => ({
    minute: 0,
    hour: 0,
    dayOfMonth: 1,
    month: 1,
    dayOfWeek: 1,
    year: 2026,
    ...o,
  });
  it("matches minute/hour/month", () => {
    const p = parseCron("30 9 * 6 *")!;
    expect(cronMatches(p, cal({ minute: 30, hour: 9, month: 6 }))).toBe(true);
    expect(cronMatches(p, cal({ minute: 31, hour: 9, month: 6 }))).toBe(false);
  });
  it("uses OR when both dom and dow are restricted", () => {
    // Fires on the 15th OR on Monday.
    const p = parseCron("0 0 15 * 1")!;
    expect(cronMatches(p, cal({ dayOfMonth: 15, dayOfWeek: 3 }))).toBe(true); // dom
    expect(cronMatches(p, cal({ dayOfMonth: 2, dayOfWeek: 1 }))).toBe(true); // dow
    expect(cronMatches(p, cal({ dayOfMonth: 2, dayOfWeek: 3 }))).toBe(false);
  });
});

describe("calendarFieldsIn (timezone)", () => {
  it("returns host-local fields without a timezone", () => {
    const d = new Date("2026-06-15T12:34:00");
    const cal = calendarFieldsIn(d);
    expect(cal.hour).toBe(d.getHours());
    expect(cal.minute).toBe(34);
  });
  it("shifts the wall clock into the target timezone", () => {
    // A fixed UTC instant renders to different wall-clock hours per zone.
    const utcNoon = new Date("2026-06-15T12:00:00Z");
    const ny = calendarFieldsIn(utcNoon, "America/New_York"); // UTC-4 in June
    const tokyo = calendarFieldsIn(utcNoon, "Asia/Tokyo"); // UTC+9
    expect(ny.hour).toBe(8);
    expect(tokyo.hour).toBe(21);
  });
});

describe("schedulerTick (cron / weekly / lifecycle)", () => {
  beforeEach(async () => {
    await clearStore();
  });
  afterEach(async () => {
    await clearStore();
  });

  const noRun = {
    isIdle: true,
    idleForMs: 60_000,
    run: async () => ({ ok: true }),
  };

  it("fires a cron task at a matching minute in the given timezone", async () => {
    await addScheduledTask({
      title: "t",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "0 9 * * *",
      timezone: "America/New_York",
    });
    // 13:00 UTC = 09:00 America/New_York (June, UTC-4) → due.
    const due = new Date("2026-06-15T13:00:00Z").getTime();
    const ran = await schedulerTick({ ...noRun, now: due });
    expect(ran.length).toBe(1);
    // 14:00 UTC = 10:00 NY → not due.
    await clearStore();
    await addScheduledTask({
      title: "t",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "0 9 * * *",
      timezone: "America/New_York",
    });
    const notDue = new Date("2026-06-15T14:00:00Z").getTime();
    expect((await schedulerTick({ ...noRun, now: notDue })).length).toBe(0);
  });

  it("fires a weekly task only on listed weekdays", async () => {
    await addScheduledTask({
      title: "w",
      prompt: "p",
      cwd: "/tmp",
      kind: "weekly",
      at: "08:00",
      daysOfWeek: [1], // Monday
    });
    // 2026-06-15 is a Monday; use a local-time 08:00.
    const monday = new Date(2026, 5, 15, 8, 0, 0).getTime();
    expect((await schedulerTick({ ...noRun, now: monday })).length).toBe(1);
    await clearStore();
    await addScheduledTask({
      title: "w",
      prompt: "p",
      cwd: "/tmp",
      kind: "weekly",
      at: "08:00",
      daysOfWeek: [1],
    });
    // 2026-06-16 is a Tuesday → not due.
    const tuesday = new Date(2026, 5, 16, 8, 0, 0).getTime();
    expect((await schedulerTick({ ...noRun, now: tuesday })).length).toBe(0);
  });

  it("does not fire a paused task", async () => {
    await addScheduledTask({
      title: "p",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "* * * * *",
      paused: true,
    });
    expect((await schedulerTick({ ...noRun, now: Date.now() })).length).toBe(0);
  });

  it("does not fire a task past its endsAt", async () => {
    const now = new Date(2026, 5, 15, 8, 0, 0).getTime();
    await addScheduledTask({
      title: "e",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "* * * * *",
      endsAt: now - 1000,
    });
    expect((await schedulerTick({ ...noRun, now })).length).toBe(0);
  });

  it("delivers a follow-up task via the run callback with the task's delivery", async () => {
    await addScheduledTask({
      title: "f",
      prompt: "do it",
      cwd: "/tmp",
      kind: "cron",
      cron: "* * * * *",
      delivery: { sessionId: "ses_abc" },
    });
    let delivered: unknown = null;
    const ran = await schedulerTick({
      isIdle: true,
      idleForMs: 60_000,
      now: Date.now(),
      run: async (task) => {
        delivered = task.delivery;
        return { ok: true };
      },
    });
    expect(ran.length).toBe(1);
    expect(delivered).toEqual({ sessionId: "ses_abc" });
  });

  it("fires an invalid-cron task never (parse failure is not-due, not a crash)", async () => {
    await addScheduledTask({
      title: "bad",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "not a cron",
    });
    expect((await schedulerTick({ ...noRun, now: Date.now() })).length).toBe(0);
  });

  it("fires at most once per minute for a cron task", async () => {
    const t = await addScheduledTask({
      title: "c",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "* * * * *",
    });
    const now = new Date(2026, 5, 15, 8, 0, 0).getTime();
    expect((await schedulerTick({ ...noRun, now })).length).toBe(1);
    // Same minute again → already ran this minute.
    expect((await schedulerTick({ ...noRun, now: now + 5000 })).length).toBe(0);
    // Next minute → due again.
    expect((await schedulerTick({ ...noRun, now: now + 60_000 })).length).toBe(1);
    await updateScheduledTask(t.id, { enabled: false });
  });

  it("does not re-enter a task whose previous run is still going", async () => {
    await addScheduledTask({
      title: "long",
      prompt: "p",
      cwd: "/tmp",
      kind: "interval",
      everyMinutes: 1,
    });
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = schedulerTick({
      isIdle: true,
      idleForMs: 60_000,
      now: Date.now(),
      run: async () => {
        started += 1;
        await gate;
        return { ok: true };
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    const second = await schedulerTick({
      isIdle: true,
      idleForMs: 60_000,
      now: Date.now() + 120_000,
      run: async () => {
        started += 1;
        return { ok: true };
      },
    });
    expect(second).toEqual([]);
    expect(started).toBe(1);
    release();
    await first;
  });

  it("queues a due task while the host is busy and runs it once when idle", async () => {
    await addScheduledTask({
      title: "q",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "* * * * *",
    });
    const now = Date.now();
    expect(
      (
        await schedulerTick({
          isIdle: false,
          idleForMs: 0,
          now,
          run: async () => ({ ok: true }),
        })
      ).length,
    ).toBe(0);
    expect((await listScheduledTasks())[0]?.queued).toBe(true);
    expect((await schedulerTick({ ...noRun, now: now + 1000 })).length).toBe(1);
    expect((await listScheduledTasks())[0]?.queued).toBe(false);
  });

  it("concurrent ticks claim a due task atomically so it starts once", async () => {
    await addScheduledTask({
      title: "race",
      prompt: "p",
      cwd: "/tmp",
      kind: "interval",
      everyMinutes: 1,
    });
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const now = Date.now();
    const run = async () => {
      started += 1;
      await gate;
      return { ok: true };
    };
    const first = schedulerTick({ isIdle: true, idleForMs: 60_000, now, run });
    const second = schedulerTick({ isIdle: true, idleForMs: 60_000, now, run });
    await new Promise((r) => setTimeout(r, 80));
    expect(started).toBe(1);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(started).toBe(1);
    expect([...a, ...b]).toHaveLength(1);
  });

  it("recovers a stale running claim whose owner pid is dead", async () => {
    const task = await addScheduledTask({
      title: "stale",
      prompt: "p",
      cwd: "/tmp",
      kind: "interval",
      everyMinutes: 1,
    });
    await updateScheduledTask(task.id, {
      runningPid: 999_999_999,
      runningSince: Date.now() - 60_000,
    });
    let ran = 0;
    const result = await schedulerTick({
      isIdle: true,
      idleForMs: 60_000,
      now: Date.now(),
      run: async () => {
        ran += 1;
        return { ok: true };
      },
    });
    expect(result).toEqual([task.id]);
    expect(ran).toBe(1);
    const saved = (await listScheduledTasks())[0];
    expect(saved?.runningPid).toBeUndefined();
    expect(saved?.lastStatus).toBe("ok");
  });

  it("recovers a stale store lock held by a dead process", async () => {
    await addScheduledTask({
      title: "lockstale",
      prompt: "p",
      cwd: "/tmp",
      kind: "interval",
      everyMinutes: 1,
    });
    mkdirSync(STORE_LOCK, { recursive: true });
    writeFileSync(join(STORE_LOCK, "owner.json"), JSON.stringify({ pid: 999_999_999, token: "dead", ts: Date.now() - 60_000 }), "utf8");
    let ran = 0;
    const result = await schedulerTick({
      isIdle: true,
      idleForMs: 60_000,
      now: Date.now(),
      run: async () => {
        ran += 1;
        return { ok: true };
      },
    });
    expect(result).toHaveLength(1);
    expect(ran).toBe(1);
  });

  it("does not start a task another host is already running", async () => {
    await addScheduledTask({
      title: "multi",
      prompt: "p",
      cwd: "/tmp",
      kind: "interval",
      everyMinutes: 1,
    });
    const moduleUrl = new URL("../dist/scheduledTasks.js", import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { schedulerTick } from ${JSON.stringify(moduleUrl)};
      await schedulerTick({
        isIdle: true,
        idleForMs: 60_000,
        now: Date.now(),
        run: async () => {
          process.stdout.write("started\\n");
          // A pending promise alone does not keep Node alive; the timer keeps
          // the child holding its runningPid claim until the parent kills it.
          await new Promise((resolve) => setTimeout(resolve, 60_000));
          return { ok: true };
        },
      });
    `,
      ],
      { stdio: ["ignore", "pipe", "pipe"], env: process.env },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("child did not start")), 5000);
        child.stdout?.on("data", (chunk) => {
          if (String(chunk).includes("started")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.stderr?.on("data", (chunk) => {
          clearTimeout(timer);
          reject(new Error(String(chunk)));
        });
      });
      const second = await schedulerTick({
        isIdle: true,
        idleForMs: 60_000,
        now: Date.now() + 120_000,
        run: async () => ({ ok: true }),
      });
      expect(second).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGKILL");
        await exited;
      }
    }
  });

  it("catches up a missed daily slot once after the host wakes", async () => {
    const created = new Date(2026, 5, 15, 7, 0, 0).getTime();
    const task = await addScheduledTask({
      title: "daily",
      prompt: "p",
      cwd: "/tmp",
      kind: "daily",
      at: "08:00",
    });
    await updateScheduledTask(task.id, { createdAt: created } as never);
    const wake = new Date(2026, 5, 15, 10, 0, 0).getTime();
    expect((await schedulerTick({ ...noRun, now: wake })).length).toBe(1);
    expect((await schedulerTick({ ...noRun, now: wake + 60_000 })).length).toBe(0);
  });

  it("does not replay a slot after the clock moves backwards", async () => {
    await addScheduledTask({
      title: "clock",
      prompt: "p",
      cwd: "/tmp",
      kind: "interval",
      everyMinutes: 1,
    });
    const now = Date.now();
    expect((await schedulerTick({ ...noRun, now })).length).toBe(1);
    expect((await schedulerTick({ ...noRun, now: now - 60_000 })).length).toBe(0);
  });
});

describe("hasPendingScheduledTasks (daemon keep-alive)", () => {
  beforeEach(async () => {
    await clearStore();
  });
  afterEach(async () => {
    await clearStore();
  });

  it("is false with an empty store", async () => {
    expect(await hasPendingScheduledTasks()).toBe(false);
  });

  it("is true with an enabled, non-paused, non-expired task", async () => {
    await addScheduledTask({
      title: "t",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "* * * * *",
    });
    expect(await hasPendingScheduledTasks()).toBe(true);
  });

  it("is false when the only task is disabled", async () => {
    const t = await addScheduledTask({
      title: "t",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "* * * * *",
    });
    await updateScheduledTask(t.id, { enabled: false });
    expect(await hasPendingScheduledTasks()).toBe(false);
  });

  it("is false when the only task is paused", async () => {
    await addScheduledTask({
      title: "t",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "* * * * *",
      paused: true,
    });
    expect(await hasPendingScheduledTasks()).toBe(false);
  });

  it("is false when the only task is past endsAt", async () => {
    const now = Date.now();
    await addScheduledTask({
      title: "t",
      prompt: "p",
      cwd: "/tmp",
      kind: "cron",
      cron: "* * * * *",
      endsAt: now - 1000,
    });
    expect(await hasPendingScheduledTasks(now)).toBe(false);
  });
});
