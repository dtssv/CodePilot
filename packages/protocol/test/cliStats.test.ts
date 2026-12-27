/**
 * Metrics end-to-end counting correctness: the projection fold over durable
 * frames must yield exact counts — for the retroactive `codepilot stats`
 * ledger here, and by construction (same projection) for the live OTLP meter.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Meter } from "@codepilot/telemetry/meter.js";
import { MetricsProjection } from "@codepilot/telemetry/metricsProjection.js";
import { aggregateSessions } from "../src/cli/stats.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function jsonl(dir: string, name: string, events: unknown[]): string {
  const file = join(dir, name);
  writeFileSync(file, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return file;
}

function fixtureEvents(): unknown[] {
  return [
    {
      type: "message",
      role: "user",
      content: [{ type: "text", text: "hi" }],
      ts: 1000,
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "working" }],
      ts: 1100,
    },
    { type: "tool_started", toolCallId: "c1", name: "bash", ts: 1200 },
    {
      type: "tool_result",
      toolCallId: "c1",
      name: "bash",
      content: "ok",
      ts: 1700,
    },
    { type: "tool_started", toolCallId: "c2", name: "write_file", ts: 1800 },
    {
      type: "permission_decision",
      invocationId: "i1",
      toolCallId: "c2",
      tool: "write_file",
      decision: "deny",
      source: "user",
      ts: 1850,
    },
    {
      type: "tool_result",
      toolCallId: "c2",
      name: "write_file",
      content: "denied",
      isError: true,
      ts: 1900,
    },
    {
      type: "usage",
      usage: {
        input: 100,
        output: 50,
        costUSD: 0.002,
        cacheRead: 800,
        cacheWrite: 200,
      },
      ts: 2000,
    },
    {
      type: "usage",
      usage: { input: 300, output: 80, costUSD: 0.005 },
      rollup: true,
      ts: 2100,
    },
    { type: "compaction", summary: "s", kind: "summary", ts: 2200 },
  ];
}

describe("metrics projection counting", () => {
  it("folds the fixture stream onto exact instrument counts", () => {
    const meter = new Meter({ enabled: false });
    const projection = new MetricsProjection(meter);
    projection.events(fixtureEvents());
    const snap = meter.snapshot();

    expect(snap.counters["codepilot.turns"]).toBe(1);
    expect(snap.counters['codepilot.tool.calls{outcome="ok",tool="bash"}']).toBe(1);
    expect(snap.counters['codepilot.tool.calls{outcome="error",tool="write_file"}']).toBe(1);
    // Latency pairs started→result by call id: bash 1700-1200=500ms.
    expect(snap.histograms['codepilot.tool.latency_ms{tool="bash"}']).toEqual({
      count: 1,
      sum: 500,
    });
    expect(snap.histograms['codepilot.tool.latency_ms{tool="write_file"}']).toEqual({ count: 1, sum: 100 });
    expect(snap.counters['codepilot.permission.denied{tool="write_file"}']).toBe(1);
    expect(snap.counters['codepilot.compactions{kind="summary"}']).toBe(1);
    // Direct and rollup rows stay in disjoint series so cross-session
    // aggregation can slice instead of double-counting child totals.
    expect(snap.counters['codepilot.tokens{direction="input",rollup="false"}']).toBe(100);
    expect(snap.counters['codepilot.tokens{direction="input",rollup="true"}']).toBe(300);
    expect(snap.counters['codepilot.tokens{direction="output",rollup="false"}']).toBe(50);
    // Money accumulates as integer micro-dollars.
    expect(snap.counters['codepilot.cost_usd_micros{rollup="false"}']).toBe(2000);
    expect(snap.counters['codepilot.cost_usd_micros{rollup="true"}']).toBe(5000);
    // Cache-hit evidence rides the same series family, sliced by direction.
    expect(snap.counters['codepilot.tokens{direction="cache_read",rollup="false"}']).toBe(800);
    expect(snap.counters['codepilot.tokens{direction="cache_write",rollup="false"}']).toBe(200);
  });

  it("malformed frames are ignored — observation never throws", () => {
    const meter = new Meter({ enabled: false });
    const projection = new MetricsProjection(meter);
    expect(() => {
      projection.event(null);
      projection.event(42);
      projection.event({ type: "tool_result" });
      projection.event({ type: "usage" });
    }).not.toThrow();
  });
});

describe("aggregateSessions over transcript files", () => {
  it("folds every jsonl in the dir into one ledger", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-stats-"));
    dirs.push(dir);
    jsonl(dir, "sess_a.jsonl", fixtureEvents());
    jsonl(dir, "sess_b.jsonl", fixtureEvents());
    const agg = aggregateSessions({ dir });
    expect(agg.sessions).toBe(2);
    expect(agg.counters["codepilot.turns"]).toBe(2);
    expect(agg.counters['codepilot.tool.calls{outcome="ok",tool="bash"}']).toBe(2);
    expect(agg.counters['codepilot.tokens{direction="input",rollup="false"}']).toBe(200);
  });

  it("tolerates corrupt lines and missing dirs", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-stats-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "broken.jsonl"),
      '{"type":"message","role":"assistant","content":[{"type":"text","text":"x"}],"ts":1}\nnot-json\n{"type":"message"',
    );
    const agg = aggregateSessions({ dir });
    expect(agg.counters["codepilot.turns"]).toBe(1);
    expect(aggregateSessions({ dir: join(dir, "nonexistent") }).sessions).toBe(0);
  });
});
