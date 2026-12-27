import { describe, expect, it } from "vitest";

import {
  pinnedStartKeyAfterPrepend,
  transcriptWindowAfterScrollDown,
  transcriptWindowRange,
  transcriptWindowStart,
} from "../src/components/transcript/transcriptWindow.js";
import { groupRows, reconcileBlocks } from "../src/state/selectors.js";
import type { Row } from "../src/state/rows.js";

describe("transcriptWindowStart", () => {
  const keys = ["a", "b", "c", "d", "e"];

  it("mounts the tail when the user has not scrolled up", () => {
    expect(transcriptWindowStart(keys, null, 3)).toBe(2);
  });

  it("keeps the pinned block first after older blocks are prepended", () => {
    const next = ["x", "y", ...keys];
    expect(transcriptWindowStart(next, "c", 3)).toBe(4);
  });

  it("falls back to the tail when the pinned block is gone", () => {
    expect(transcriptWindowStart(keys, "missing", 3)).toBe(2);
  });
});

describe("transcriptWindowRange", () => {
  const keys = Array.from({ length: 20 }, (_, i) => `k${i}`);

  it("caps the mounted slice when the user has scrolled up", () => {
    const range = transcriptWindowRange(keys, "k2", 4, 6);
    expect(range).toEqual({ start: 2, end: 8 });
    expect(range.end - range.start).toBeLessThanOrEqual(6);
  });

  it("keeps the tail mounted when the user is at the bottom", () => {
    expect(transcriptWindowRange(keys, null, 4, 6)).toEqual({
      start: 16,
      end: 20,
    });
  });

  it("keeps a 10k-block session inside the mounted cap", () => {
    const many = Array.from({ length: 10_000 }, (_, i) => `k${i}`);
    const range = transcriptWindowRange(many, null);
    expect(range.end - range.start).toBeLessThanOrEqual(96);
    const scrolled = transcriptWindowRange(many, "k100");
    expect(scrolled.end - scrolled.start).toBeLessThanOrEqual(96);
  });
});

describe("transcriptWindowAfterScrollDown", () => {
  const keys = Array.from({ length: 20 }, (_, i) => `k${i}`);

  it("advances the window and drops blocks that left the top", () => {
    expect(transcriptWindowAfterScrollDown(keys, 2, 6, 3)).toEqual({
      start: 5,
      end: 11,
    });
  });

  it("snaps back to the tail when the window reaches the end", () => {
    const range = transcriptWindowAfterScrollDown(keys, 14, 6, 3);
    expect(range.end).toBe(20);
  });
});

describe("pinnedStartKeyAfterPrepend", () => {
  it("pins the previously mounted start while the user is reading upward", () => {
    expect(pinnedStartKeyAfterPrepend(["c", "d", "e"], ["a", "b", "c", "d", "e"], 0, null, true)).toBe("c");
  });

  it("leaves the tail window alone while the user is at the bottom", () => {
    expect(pinnedStartKeyAfterPrepend(["c", "d", "e"], ["a", "b", "c", "d", "e"], 0, null, false)).toBeNull();
  });

  it("keeps an existing reveal pin", () => {
    expect(pinnedStartKeyAfterPrepend(["c", "d"], ["a", "c", "d"], 0, "c", true)).toBe("c");
  });
});

describe("long-session window budgets", () => {
  it("keeps 10k-block scroll interactions inside a bounded latency budget", () => {
    const keys = Array.from({ length: 10_000 }, (_, i) => `k${i}`);
    const started = performance.now();
    for (let step = 0; step < 500; step++) {
      const anchor = keys[Math.min(keys.length - 1, 100 + step * 10)]!;
      const range = transcriptWindowRange(keys, anchor);
      expect(range.end - range.start).toBeLessThanOrEqual(96);
      const slid = transcriptWindowAfterScrollDown(keys, range.start);
      expect(slid.end - slid.start).toBeLessThanOrEqual(96);
    }
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("builds and reconciles 10k rows under budget and mounts only the capped tail", () => {
    const rows: Row[] = Array.from({ length: 10_000 }, (_, i) => ({
      kind: "message",
      at: i,
      msg: {
        id: `m${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        text: `message ${i}`,
        streaming: false,
      },
    }));
    const started = performance.now();
    const blocks = groupRows(rows);
    const reconciled = reconcileBlocks(blocks, groupRows(rows));
    const range = transcriptWindowRange(
      reconciled.map((block) => block.key),
      null,
    );
    expect(performance.now() - started).toBeLessThan(1500);
    expect(reconciled.length).toBeGreaterThanOrEqual(9_000);
    expect(range.end - range.start).toBeLessThanOrEqual(96);
    expect(range.end).toBe(reconciled.length);
  });
});
