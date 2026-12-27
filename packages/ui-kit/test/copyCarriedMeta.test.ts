// Evidence tests for the copy-carried metadata: the transient-cleanup filter
// scan and the deep id-lookup scan must both stay dead in live folds, and the
// transient bookkeeping must agree exactly with what the cleanup would remove.
// The instrumentation counts toSkeleton conversions — a full-array scan at
// n rows costs n conversions, so conversions-per-event is a direct meter of
// scan behavior. Correctness invariants are asserted behaviorally: retry
// banners appear during a storm and are cleared by the next real activity.
import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts";
import {
  domTranscriptProjectionPolicy,
  projectTranscriptEvent,
  terminalTranscriptProjectionPolicy,
  type TranscriptProjectionAdapter,
  type TranscriptRowSkeleton,
} from "../src/index.js";

type TestRow = { skeleton: TranscriptRowSkeleton; at: number };

function instrumentedAdapter(): {
  adapter: TranscriptProjectionAdapter<TestRow>;
  conversions: () => number;
  reset: () => void;
} {
  let count = 0;
  return {
    adapter: {
      policy: domTranscriptProjectionPolicy,
      toSkeleton: (row) => {
        count++;
        return row.skeleton;
      },
      fromSkeleton: (skeleton, context) => ({ skeleton, at: context.at }),
    },
    conversions: () => count,
    reset: () => {
      count = 0;
    },
  };
}

function messageEvents(count: number, startSeq: number, startTs: number): Event[] {
  const events: Event[] = [];
  for (let i = 0; i < count; i++) {
    const seq = startSeq + i;
    if (seq % 3 === 0) {
      events.push({
        type: "tool_call",
        id: `c${seq}`,
        name: "bash",
        input: { command: "x" },
        ts: startTs + i,
      } as Event);
      events.push({
        type: "tool_result",
        toolCallId: `c${seq}`,
        name: "bash",
        content: "out",
        ts: startTs + i + 0.5,
      } as Event);
    } else {
      events.push({
        type: "message",
        id: `m${seq}`,
        role: "assistant",
        content: [{ type: "text", text: `message ${seq}` }],
        ts: startTs + i,
      } as Event);
    }
  }
  return events;
}

function foldLive(rows: TestRow[], events: Event[], adapter: TranscriptProjectionAdapter<TestRow>): TestRow[] {
  let next = rows;
  for (const event of events) {
    const out = projectTranscriptEvent(next, event, adapter, { replay: false });
    if (out.handled) next = out.rows;
  }
  return next;
}

describe("copy-carried metadata — scan behavior metered by conversions", () => {
  it("conversions per event do not grow with transcript length", () => {
    const { adapter, conversions, reset } = instrumentedAdapter();

    const measure = (size: number): number => {
      let rows = foldLive([], messageEvents(size, 0, 0), adapter);
      reset();
      const probe = messageEvents(60, size * 10, size * 10);
      rows = foldLive(rows, probe, adapter);
      return conversions() / probe.length;
    };

    const small = measure(300);
    const large = measure(2400);
    // A scanning implementation pays O(n) conversions per event: the ratio
    // would scale with size (8x here). Incremental metadata pays a bounded
    // constant — the window scan plus the write conversions — regardless of
    // how long the transcript already is. Allow generous slack for window
    // effects; what must be absent is linear growth.
    expect(large / small).toBeLessThan(3);
    expect(large).toBeLessThan(100);
  });

  it("retry banners are projected during a storm and cleared by the next real activity", () => {
    const { adapter } = instrumentedAdapter();
    let rows = foldLive([], messageEvents(30, 0, 0), adapter);

    const retryEvent = {
      type: "retry",
      attempt: 2,
      maxAttempts: 5,
      delayMs: 1000,
      reason: "rate limit",
      ts: 100,
    } as Event;
    rows = foldLive(rows, [retryEvent], adapter);
    const banners = rows.filter((r) => r.skeleton.kind === "retry");
    expect(banners.length).toBe(1);

    // the storm ends: real activity resumes — the banner must leave the rows
    rows = foldLive(rows, messageEvents(3, 900, 200), adapter);
    expect(rows.filter((r) => r.skeleton.kind === "retry")).toHaveLength(0);

    // and the projection must stay correct afterwards: every seeded message
    // is still exactly where the scan would find it
    const texts = rows
      .filter((r) => r.skeleton.kind === "message")
      .map((r) => (r.skeleton as Extract<TranscriptRowSkeleton, { kind: "message" }>).message.text);
    expect(texts.some((t) => t.includes("message 1"))).toBe(true);
  });

  it("bookkeeping survives interleaved storms: no false fast-path with live banners", () => {
    const { adapter } = instrumentedAdapter();
    let rows = foldLive([], messageEvents(40, 0, 0), adapter);

    // storm, partial resume, storm again — the count must never claim
    // zero while a banner row is still in the array
    const retry = (attempt: number, ts: number) =>
      ({
        type: "retry",
        attempt,
        maxAttempts: 5,
        delayMs: 500,
        reason: "429",
        ts,
      }) as Event;
    rows = foldLive(rows, [retry(1, 50)], adapter);
    rows = foldLive(rows, messageEvents(2, 800, 60), adapter); // cleared
    rows = foldLive(rows, [retry(2, 70), retry(3, 71)], adapter); // two banners
    const bannersNow = rows.filter((r) => r.skeleton.kind === "retry").length;
    expect(bannersNow).toBeGreaterThan(0);

    // while banners live, a tool_call must still project correctly (no
    // transient-induced row loss), and afterwards everything clears
    rows = foldLive(rows, messageEvents(4, 950, 80), adapter);
    expect(rows.filter((r) => r.skeleton.kind === "retry")).toHaveLength(0);
    const toolRows = rows.filter((r) => r.skeleton.kind === "tool");
    expect(toolRows.length).toBeGreaterThan(0);
  });

  it("terminal policy: transient error rows are cleared by the next activity", () => {
    // In terminal policy a recoverable rate-limit error becomes a ROW (not a
    // notice), appended directly onto the live array — the increment path this
    // test exercises. If the count never rises, the fast path skips cleanup
    // and the banner lives forever.
    let _conversions = 0;
    const adapter: TranscriptProjectionAdapter<TestRow> = {
      policy: terminalTranscriptProjectionPolicy,
      toSkeleton: (row) => {
        _conversions++;
        return row.skeleton;
      },
      fromSkeleton: (skeleton, context) => ({ skeleton, at: context.at }),
    };
    let rows = foldLive([], messageEvents(90, 0, 0), adapter);

    const rateLimitError = {
      type: "error",
      message: "429 too many requests",
      recoverable: true,
      ts: 100,
    } as Event;
    rows = foldLive(rows, [rateLimitError], adapter);
    expect(rows.filter((r) => r.skeleton.kind === "error")).toHaveLength(1);

    rows = foldLive(rows, messageEvents(2, 950, 110), adapter);
    expect(rows.filter((r) => r.skeleton.kind === "error")).toHaveLength(0);
  });

  it("terminal policy: transient row predating the metadata build is still counted", () => {
    // Small arrays never build metadata (the window covers them). A transient
    // error row appended while small, followed by growth past the window, makes
    // the first deep lookup build metadata over an array that ALREADY contains
    // the banner — the build itself must count it, or the count claims zero
    // while the banner lives and the fast path never cleans it.
    const adapter: TranscriptProjectionAdapter<TestRow> = {
      policy: terminalTranscriptProjectionPolicy,
      toSkeleton: (row) => row.skeleton,
      fromSkeleton: (skeleton, context) => ({ skeleton, at: context.at }),
    };
    let rows = foldLive([], messageEvents(20, 0, 0), adapter);
    const rateLimitError = {
      type: "error",
      message: "429 too many requests",
      recoverable: true,
      ts: 100,
    } as Event;
    rows = foldLive(rows, [rateLimitError], adapter);
    expect(rows.filter((r) => r.skeleton.kind === "error")).toHaveLength(1);
    // growth well past the window without touching the banner, then activity
    rows = foldLive(rows, messageEvents(80, 500, 110), adapter);
    expect(rows.filter((r) => r.skeleton.kind === "error")).toHaveLength(0);
  });

  it("folding the same source array twice yields identical content (discarded-render path)", () => {
    const { adapter } = instrumentedAdapter();
    const base = foldLive([], messageEvents(120, 0, 0), adapter);
    const probe = messageEvents(5, 700, 200);

    // the second fold of the SAME source array finds the metadata already
    // carried away — it must rebuild and still answer exactly correctly
    const first = foldLive(base, probe, adapter);
    const second = foldLive(base, probe, adapter);

    expect(second.length).toBe(first.length);
    for (let i = 0; i < second.length; i++) {
      expect(second[i]!.skeleton).toEqual(first[i]!.skeleton);
    }
  });
});
