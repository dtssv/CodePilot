import { performance } from "node:perf_hooks";
import { Text } from "ink";
import React from "react";
import { describe, expect, it } from "vitest";

import { buildTranscriptEntries, entryTop, lastFocusable, nextFocusable, scrollToShow } from "../src/ui/app/entries.js";
import { rowHeight } from "../src/ui/app/helpers.js";
import {
  createTranscriptIndex,
  indexedEntryMeta,
  indexedRunsForKey,
  lastFocusableIndexed,
  nextFocusableIndexed,
  syncTranscriptIndex,
  type TranscriptIndex,
  transcriptIndexEntryAtScreenY,
  transcriptIndexEntryTop,
  transcriptIndexLayout,
  transcriptIndexScrollToShow,
  visibleTranscriptEntries,
} from "../src/ui/app/transcriptIndex.js";
import { type InteractionState, initialInteraction, interactionReducer } from "../src/ui/interaction.js";
import { type Row, settledCount, type ToolRow } from "../src/ui/state.js";
import { entryAtScreenY, type ViewportLayout, viewportLayout } from "../src/ui/TranscriptViewport.js";

const welcome = React.createElement(Text, null, "welcome");
const cols = 80;

function assistant(id: string, text: string, streaming = false): Row {
  return { kind: "assistant", msg: { id, role: "assistant", text, streaming } } as unknown as Row;
}
function user(id: string, text = "hi"): Row {
  return { kind: "user", id, text };
}
function tool(id: string, over: Partial<ToolRow> = {}): Row {
  return {
    kind: "tool",
    tool: {
      id,
      name: "bash",
      inputSummary: "ls",
      category: "bash",
      target: "ls",
      status: "ok",
      resultText: "out",
      ...over,
    },
  };
}

function sync(
  index: TranscriptIndex,
  rows: readonly Row[],
  interaction: InteractionState = initialInteraction,
  extra: Partial<Parameters<typeof syncTranscriptIndex>[1]> = {},
) {
  return syncTranscriptIndex(index, {
    rows,
    cols,
    interaction,
    measured: new Map(),
    measuredChanged: null,
    busy: false,
    ...extra,
  });
}

function expectedEntries(rows: readonly Row[], interaction: InteractionState, measured: ReadonlyMap<string, number>) {
  const keys = rows.map((row, _i) =>
    row.kind === "user"
      ? `u:${row.id}`
      : row.kind === "assistant"
        ? `a:${row.msg.id}`
        : row.kind === "tool"
          ? `t:${row.tool.id}`
          : `${row.kind}:${"at" in row ? row.at : 0}`,
  );
  // Re-derive duplicate suffixes exactly like rowKeys().
  const seen = new Map<string, number>();
  const fullKeys = keys.map((base) => {
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}#${n}`;
  });
  const entries = buildTranscriptEntries({
    rows,
    keys: fullKeys,
    cols,
    interaction,
    welcome,
    liveFrom: rows.length,
    liveMaxLines: 10,
  });
  const heights = entries.map((e) => measured.get(e.key) ?? e.height);
  return { entries, heights };
}

function parity(
  index: TranscriptIndex,
  rows: readonly Row[],
  interaction: InteractionState,
  measured: ReadonlyMap<string, number>,
  height = 12,
  scroll = 0,
): void {
  const expected = expectedEntries(rows, interaction, measured);
  expect(index.entries.map((e) => e.key)).toEqual(expected.entries.map((e) => e.key));
  expect(index.entries.map((e) => e.interactive)).toEqual(expected.entries.map((e) => e.interactive));
  expect(index.entries.map((e) => e.open)).toEqual(expected.entries.map((e) => e.open));
  expect(index.entries.map((e) => e.drill)).toEqual(expected.entries.map((e) => e.drill));
  const layout = transcriptIndexLayout(index, height, scroll);
  const expectedLayout = viewportLayout(expected.heights, height, scroll);
  expect(layout).toEqual(expectedLayout);
  const visible = visibleTranscriptEntries(index, layout, {
    rows,
    welcome,
    interaction,
    liveFrom: index.settled,
    liveMaxLines: 10,
  });
  expect(visible.map((e) => e.key)).toEqual(expected.entries.slice(expectedLayout.start, expectedLayout.end).map((e) => e.key));
  for (const y of [0, 1, layout.bodyTop, layout.bodyTop + 2, height - 1]) {
    expect(transcriptIndexEntryAtScreenY(index, layout, y)).toBe(entryAtScreenY(expected.heights, expectedLayout, y));
  }
  for (const target of [0, 1, Math.floor(index.entries.length / 2), index.entries.length - 1]) {
    expect(transcriptIndexEntryTop(index, target)).toBe(entryTop(expected.heights, target));
    expect(transcriptIndexScrollToShow(index, height, scroll, target)).toBe(scrollToShow(expected.heights, height, scroll, target));
  }
  expect(lastFocusableIndexed(index)).toBe(lastFocusable(expected.entries));
  for (const from of [-1, 0, 1, Math.max(0, index.focusable[0] ?? 0)]) {
    for (const delta of [-1, 1]) {
      expect(nextFocusableIndexed(index, from, delta)).toBe(nextFocusable(expected.entries, from, delta));
    }
  }
}

describe("TranscriptIndex parity with the pure builders", () => {
  it("matches entries, layout, hit-testing, focus and scroll math across interactions", () => {
    const rows: Row[] = [
      user("u1", "hello"),
      assistant("a1", "world\nwith lines"),
      { kind: "usage", usage: { input: 1, output: 2 }, at: 1 } as unknown as Row,
      tool("t1", {
        subagents: [
          { index: 0, objective: "one", state: "running", steps: [], text: "" },
          { index: 1, objective: "two", state: "ok", steps: [], text: "done" },
        ],
      }),
      user("u1", "again"),
    ];
    const index = createTranscriptIndex();
    let interaction = initialInteraction;
    sync(index, rows, interaction);
    parity(index, rows, interaction, new Map());

    interaction = interactionReducer(interaction, { type: "focus", index: 4 });
    sync(index, rows, interaction);
    parity(index, rows, interaction, new Map());

    interaction = interactionReducer(interaction, { type: "toggle", key: "t:t1", open: false });
    sync(index, rows, interaction);
    parity(index, rows, interaction, new Map(), 10, 3);

    interaction = interactionReducer(interaction, { type: "focus", index: 1 });
    sync(index, rows, interaction);
    parity(index, rows, interaction, new Map(), 8, 5);

    expect(indexedRunsForKey(index, "t:t1")).toHaveLength(2);
    expect(indexedRunsForKey(index, "missing")).toEqual([]);
  });

  it("applies measured overrides and width changes without drift", () => {
    const rows: Row[] = [user("u1"), assistant("a1", "a long line that wraps\nsecond line"), tool("t1")];
    const index = createTranscriptIndex();
    sync(index, rows);
    const measured = new Map<string, number>([["u:u1", 9]]);
    sync(index, rows, initialInteraction, { measured, measuredChanged: new Set(["u:u1"]) });
    parity(index, rows, initialInteraction, measured, 10, 2);

    const wideIndex = createTranscriptIndex();
    syncTranscriptIndex(wideIndex, {
      rows,
      cols: 140,
      interaction: initialInteraction,
      measured,
      measuredChanged: null,
      busy: false,
    });
    const expected = expectedEntries(rows, initialInteraction, measured);
    const wideHeights = buildTranscriptEntries({
      rows,
      keys: expected.entries.slice(1).map((e) => e.key),
      cols: 140,
      interaction: initialInteraction,
      welcome,
      liveFrom: rows.length,
      liveMaxLines: 10,
    }).map((e) => measured.get(e.key) ?? e.height);
    expect(wideIndex.tree.total()).toBe(wideHeights.reduce((a, b) => a + Math.max(1, b), 0));
  });

  it("handles appends, streaming tail updates, middle edits and truncation incrementally", () => {
    const index = createTranscriptIndex();
    let rows: Row[] = [user("u1"), assistant("a1", "first", true)];
    sync(index, rows, initialInteraction, { busy: true });
    parity(index, rows, initialInteraction, new Map());

    const prefixMeta = index.entries[1];
    rows = [...rows, tool("t1", { status: "running" })];
    sync(index, rows, initialInteraction, { busy: true });
    expect(index.entries[1]).toBe(prefixMeta); // unchanged prefix reused
    parity(index, rows, initialInteraction, new Map());
    expect(index.settled).toBe(settledCount(rows, true));

    // Streaming replaces the tail row object; only the suffix is rebuilt.
    const before = index.entries[1];
    rows = [...rows.slice(0, 1), assistant("a1", "first\nsecond\nthird", true), rows[2]!];
    sync(index, rows, initialInteraction, { busy: true });
    expect(index.entries[1]).toBe(before);
    parity(index, rows, initialInteraction, new Map());

    // Middle edit (tool completes) shifts no keys but changes its height.
    rows = [...rows.slice(0, 2), tool("t1", { status: "ok", resultText: "line\n".repeat(12) })];
    sync(index, rows, initialInteraction, { busy: false });
    parity(index, rows, initialInteraction, new Map());

    // Truncate rows entirely (rewind/clear) and ensure duplicate key counts reset.
    rows = [user("u1", "fresh"), user("u1", "fresh again")];
    sync(index, rows);
    parity(index, rows, initialInteraction, new Map());
    expect(index.keys).toEqual(["u:u1", "u:u1#1"]);

    // Duplicate suffix generation after an append following a truncation.
    rows = [...rows, user("u1", "third")];
    sync(index, rows);
    parity(index, rows, initialInteraction, new Map());
    expect(index.keys).toEqual(["u:u1", "u:u1#1", "u:u1#2"]);
  });

  it("tracks settledCount through streaming, retries and idle transitions", () => {
    const index = createTranscriptIndex();
    let rows: Row[] = [user("u1"), assistant("a1", "x", true)];
    sync(index, rows, initialInteraction, { busy: true });
    expect(index.settled).toBe(1);
    expect(index.settled).toBe(settledCount(rows, true));

    rows = [...rows, tool("t1")];
    sync(index, rows, initialInteraction, { busy: true });
    expect(index.settled).toBe(1);

    rows = [rows[0]!, assistant("a1", "done", false), rows[2]!];
    sync(index, rows, initialInteraction, { busy: true });
    expect(index.settled).toBe(rows.length);

    rows = [...rows, { kind: "retry", attempt: 1, maxAttempts: 3, delayMs: 1, reason: "x" } as unknown as Row];
    sync(index, rows, initialInteraction, { busy: true });
    expect(index.settled).toBe(rows.length - 1);
    expect(index.settled).toBe(settledCount(rows, true));

    sync(index, rows, initialInteraction, { busy: false });
    expect(index.settled).toBe(rows.length);
  });
});

function tenKRows(): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < 10_000; i++) {
    rows.push(i % 2 === 0 ? user(`u${i}`, `prompt ${i}`) : assistant(`a${i}`, `reply ${i}\nsecond line ${i}`));
  }
  return rows;
}

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
}

describe("TranscriptIndex 10k-message latency budgets", () => {
  // Generous deterministic budgets: the index path should stay far below a
  // 60fps frame on normal machines and still have headroom on loaded CI.
  const p95BudgetMs = 50;
  const totalBudgetMs = 1_500;

  it("keeps scroll and input frames windowed over 10k rows", () => {
    const rows = tenKRows();
    const index = createTranscriptIndex();
    sync(index, rows);
    const frameTimes: number[] = [];
    let interaction = initialInteraction;
    const frames = 120;
    const start = performance.now();
    for (let frame = 0; frame < frames; frame++) {
      const t0 = performance.now();
      const scroll = frame % 2 === 0 ? 0 : (frame * 7) % 400;
      interaction = { ...interaction, scroll };
      const synced = sync(index, rows, interaction);
      const layout = transcriptIndexLayout(synced, 30, scroll);
      const visible = visibleTranscriptEntries(synced, layout, {
        rows,
        welcome,
        interaction,
        liveFrom: synced.settled,
        liveMaxLines: 24,
      });
      expect(visible.length).toBeLessThan(60);
      expect(visible.length).toBeGreaterThan(0);
      frameTimes.push(performance.now() - t0);
    }
    const total = performance.now() - start;
    expect(total).toBeLessThan(totalBudgetMs);
    expect(percentile(frameTimes, 0.95)).toBeLessThan(p95BudgetMs);
  });

  it("keeps streaming token frames incremental over 10k rows", () => {
    const base = tenKRows().slice(0, 9_999);
    let rows: Row[] = [...base, assistant("a-stream", "t", true)];
    const index = createTranscriptIndex();
    sync(index, rows, initialInteraction, { busy: true });
    const prefixMeta = index.entries[1];
    const frameTimes: number[] = [];
    const frames = 200;
    const start = performance.now();
    for (let frame = 0; frame < frames; frame++) {
      const t0 = performance.now();
      const text = `token ${frame} `.repeat(1 + (frame % 5));
      rows = [...base, assistant("a-stream", text, true)];
      const synced = sync(index, rows, initialInteraction, { busy: true });
      const layout = transcriptIndexLayout(synced, 30, 0);
      const visible = visibleTranscriptEntries(synced, layout, {
        rows,
        welcome,
        interaction: initialInteraction,
        liveFrom: synced.settled,
        liveMaxLines: 24,
      });
      // Prefix metadata is reused — the frame does not rebuild 10k entries.
      expect(synced.entries[1]).toBe(prefixMeta);
      expect(visible.length).toBeLessThan(60);
      frameTimes.push(performance.now() - t0);
    }
    const total = performance.now() - start;
    expect(total).toBeLessThan(totalBudgetMs);
    expect(percentile(frameTimes, 0.95)).toBeLessThan(p95BudgetMs);
  });
});
