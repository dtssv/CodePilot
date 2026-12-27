import { describe, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STATS_MAX_DAYS,
  appendUsage,
  clampDays,
  dayKey,
  dayList,
  loadStats,
  pruneUsage,
  readUsage,
  summarize,
  type GatewayUsageRecord,
} from "../src/gateway/stats.js";

const TZ = 480; // UTC+8, fixed so the tests do not depend on the host clock.
/** 2026-11-20 12:00 local (UTC+8). */
const NOON = Date.parse("2026-11-20T04:00:00.000Z");
const DAY = 86_400_000;

function rec(over: Partial<GatewayUsageRecord> = {}): GatewayUsageRecord {
  return {
    t: NOON,
    ep: "/v1/gateway",
    d: "openai-chat",
    p: "openai",
    m: "gpt-4.1",
    ok: true,
    ...over,
  };
}

describe("clampDays", () => {
  it("caps at 30 and floors at 1", () => {
    expect(clampDays(99)).toBe(STATS_MAX_DAYS);
    expect(clampDays(0)).toBe(1);
    expect(clampDays(-5)).toBe(1);
    expect(clampDays(3)).toBe(3);
  });

  it("falls back to the default for a missing or non-finite window", () => {
    expect(clampDays(undefined)).toBe(7);
    expect(clampDays(Number.NaN)).toBe(7);
  });
});

describe("dayKey / dayList", () => {
  it("buckets by the local calendar day, not UTC", () => {
    // 2026-11-20T21:00Z is already the 21st in UTC+8.
    expect(dayKey(Date.parse("2026-11-20T21:00:00.000Z"), TZ)).toBe("2026-11-21");
    expect(dayKey(Date.parse("2026-11-20T21:00:00.000Z"), 0)).toBe("2026-11-20");
  });

  it("lists the window oldest-first and ends on today", () => {
    const days = dayList(NOON, 3, TZ);
    expect(days).toEqual(["2026-11-18", "2026-11-19", "2026-11-20"]);
  });
});

describe("host-offset fallback arms", () => {
  it("dayKey without an explicit offset still yields a calendar-shaped key", () => {
    const key = dayKey(Date.parse("2026-11-20T12:00:00.000Z"));
    expect(key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("dayList without an explicit offset ends on the host's today", () => {
    const days = dayList(Date.now(), 2);
    expect(days).toHaveLength(2);
    expect(days[1]).toBe(dayKey(Date.now()));
  });

  it("explicit and host-derived keys agree when the host offset is passed", () => {
    const ts = Date.parse("2026-11-20T12:00:00.000Z");
    const hostOff = -new Date(ts).getTimezoneOffset();
    expect(dayKey(ts, hostOff)).toBe(dayKey(ts));
  });
});

describe("summarize", () => {
  it("aggregates tokens, cache hits and success rate per day/provider/model", () => {
    const records = [rec({ i: 100, o: 20, cr: 300 }), rec({ i: 50, o: 10, cr: 150 }), rec({ i: 10, o: 0, ok: false, err: "rate_limit" })];
    const s = summarize(records, { days: 1, now: NOON, tzOffsetMinutes: TZ });
    expect(s.buckets).toHaveLength(1);
    const b = s.buckets[0];
    expect(b).toMatchObject({
      day: "2026-11-20",
      provider: "openai",
      model: "gpt-4.1",
      requests: 3,
      ok: 2,
      failed: 1,
      inputTokens: 160,
      outputTokens: 30,
      totalTokens: 190,
      cacheReadTokens: 450,
    });
    expect(b.successRate).toBeCloseTo(2 / 3);
    // cacheRead / (cacheRead + input) — 450 / 610.
    expect(b.cacheHitRate).toBeCloseTo(450 / 610);
  });

  it("keeps provider and model apart, and sorts newest + busiest first", () => {
    const records = [
      rec({ t: NOON - DAY, p: "anthropic", m: "claude-sonnet-4-5", i: 5 }),
      rec({ p: "openai", m: "gpt-4.1", i: 1 }),
      rec({ p: "openai", m: "gpt-4.1", i: 1 }),
      rec({ p: "gemini", m: "gemini-2.5-pro", i: 1 }),
    ];
    const s = summarize(records, { days: 7, now: NOON, tzOffsetMinutes: TZ });
    expect(s.buckets.map((b) => `${b.day}/${b.provider}/${b.model}`)).toEqual([
      "2026-11-20/openai/gpt-4.1",
      "2026-11-20/gemini/gemini-2.5-pro",
      "2026-11-19/anthropic/claude-sonnet-4-5",
    ]);
  });

  it("ignores records outside the window and returns every day in the axis", () => {
    const s = summarize([rec({ t: NOON - 10 * DAY, i: 999 })], {
      days: 2,
      now: NOON,
      tzOffsetMinutes: TZ,
    });
    expect(s.buckets).toHaveLength(0);
    expect(s.dayList).toEqual(["2026-11-19", "2026-11-20"]);
    expect(s.totals.requests).toBe(0);
  });

  it("never lets one malformed record blank the view", () => {
    const records = [{ t: Number.NaN } as GatewayUsageRecord, rec({ i: 7 }), { ...rec(), t: undefined } as unknown as GatewayUsageRecord];
    const s = summarize(records, { days: 1, now: NOON, tzOffsetMinutes: TZ });
    expect(s.totals.requests).toBe(1);
    expect(s.totals.inputTokens).toBe(7);
  });

  it("rolls up per endpoint so the alias paths are visible", () => {
    const records = [rec({ ep: "/v1/gateway" }), rec({ ep: "/v1/messages", ok: false }), rec({ ep: "/v1/gateway" })];
    const s = summarize(records, { days: 1, now: NOON, tzOffsetMinutes: TZ });
    const byEp = Object.fromEntries(s.endpoints.map((e) => [e.endpoint, e]));
    expect(byEp["/v1/gateway"].requests).toBe(2);
    expect(byEp["/v1/gateway"].successRate).toBe(1);
    expect(byEp["/v1/messages"].failed).toBe(1);
    expect(byEp["/v1/messages"].successRate).toBe(0);
  });

  it("treats a missing ok flag as success", () => {
    const { ok: _drop, ...withoutOk } = rec({ i: 1 });
    const s = summarize([withoutOk as GatewayUsageRecord], {
      days: 1,
      now: NOON,
      tzOffsetMinutes: TZ,
    });
    expect(s.totals.ok).toBe(1);
  });
});

describe("storage round-trip", () => {
  it("appends, reads back, and prunes past retention", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gw-stats-"));
    try {
      await appendUsage(rec({ i: 10, o: 5 }), { dir, now: NOON });
      await appendUsage(rec({ t: NOON - 60 * DAY, i: 99 }), { dir, now: NOON });

      const kept = await readUsage({ dir, now: NOON });
      expect(kept).toHaveLength(1);
      expect(kept[0].i).toBe(10);

      const s = await loadStats({
        dir,
        days: 1,
        now: NOON,
        tzOffsetMinutes: TZ,
      });
      expect(s.totals.requests).toBe(1);
      expect(s.totals.totalTokens).toBe(15);

      const pruned = await pruneUsage({ dir, now: NOON });
      expect(pruned.dropped).toBe(1);
      expect(await readUsage({ dir, now: NOON })).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns an empty view when the log does not exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gw-stats-empty-"));
    try {
      const s = await loadStats({
        dir,
        days: 30,
        now: NOON,
        tzOffsetMinutes: TZ,
      });
      expect(s.totals.requests).toBe(0);
      expect(s.dayList).toHaveLength(30);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips a corrupt line instead of failing the read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gw-stats-corrupt-"));
    try {
      await appendUsage(rec({ i: 3 }), { dir, now: NOON });
      const { writeFile } = await import("node:fs/promises");
      await writeFile(join(dir, "usage.jsonl"), `{not json\n${JSON.stringify(rec({ i: 4 }))}\n`);
      const s = await loadStats({
        dir,
        days: 1,
        now: NOON,
        tzOffsetMinutes: TZ,
      });
      expect(s.totals.requests).toBe(1);
      expect(s.totals.inputTokens).toBe(4);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
