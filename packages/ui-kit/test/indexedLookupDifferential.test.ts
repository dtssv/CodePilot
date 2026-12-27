// Differential correctness proof for the position-indexed id lookups. The
// reference here is the plain backward scan semantics — the definition the
// index must agree with — applied to the live rows array at every step of
// randomized folds. Any divergence means tool results would attach to wrong
// rows or messages merge incorrectly.
import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts";
import { domTranscriptProjectionPolicy, projectTranscriptEvent, type TranscriptProjectionAdapter, type TranscriptRowSkeleton } from "../src/index.js";
import { findLastMessageIndex, findLastToolIndex } from "../src/transcriptRowOps.js";

type TestRow = { skeleton: TranscriptRowSkeleton; at: number };

const adapter: TranscriptProjectionAdapter<TestRow> = {
  policy: domTranscriptProjectionPolicy,
  toSkeleton: (row) => row.skeleton,
  fromSkeleton: (skeleton, context) => ({ skeleton, at: context.at }),
};

/** Reference semantics: the plain backward scan, no index involved. */
function referenceFindLast(rows: TestRow[], kind: "message" | "tool", id: string): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const skeleton = rows[i]!.skeleton;
    if (skeleton?.kind === kind) {
      const rowId = kind === "message" ? skeleton.message.id : skeleton.tool.id;
      if (rowId === id) return i;
    }
  }
  return -1;
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Randomized transcript shape: fresh and duplicate message ids (dedup merge
 * path), tool calls whose results land soon or many rows later. */
function generateEvents(rand: () => number, count: number): Event[] {
  const events: Event[] = [];
  const openCalls: string[] = [];
  let msgSeq = 0;
  let callSeq = 0;
  for (let i = 0; i < count; i++) {
    const pick = rand();
    if (pick < 0.3) {
      // fresh user/assistant message
      msgSeq++;
      events.push({
        type: "message",
        id: `m${msgSeq}`,
        role: rand() < 0.5 ? "user" : "assistant",
        content: [{ type: "text", text: `message ${msgSeq}` }],
        ts: i,
      } as Event);
    } else if (pick < 0.4 && msgSeq > 0) {
      // duplicate terminal message id — the dedup merge path
      const dup = 1 + Math.floor(rand() * msgSeq);
      events.push({
        type: "message",
        id: `m${dup}`,
        role: "assistant",
        content: [{ type: "text", text: `redelivered ${dup}` }],
        ts: i,
      } as Event);
    } else if (pick < 0.65) {
      callSeq++;
      const id = `c${callSeq}`;
      openCalls.push(id);
      events.push({
        type: "tool_call",
        id,
        name: "bash",
        input: { command: "x" },
        ts: i,
      } as Event);
    } else if (openCalls.length > 0) {
      // resolve a call — sometimes the most recent, sometimes one far back
      const deep = rand() < 0.4;
      const idx = deep ? Math.floor(rand() * openCalls.length) : openCalls.length - 1;
      const id = openCalls.splice(idx, 1)[0]!;
      events.push({
        type: "tool_result",
        toolCallId: id,
        name: "bash",
        content: "out",
        ts: i,
      } as Event);
    }
  }
  return events;
}

function foldAndProbe(replay: boolean, seed: number, eventCount: number): void {
  const rand = rng(seed);
  const events = generateEvents(rand, eventCount);
  let rows: TestRow[] = [];
  // ids probed after each event: a mix of plausibly-present and never-existing
  let mismatch = 0;
  for (let e = 0; e < events.length; e++) {
    const out = projectTranscriptEvent(rows, events[e]!, adapter, { replay });
    if (out.handled) rows = out.rows;
    const probes: Array<["message" | "tool", string]> = [];
    const msgProbe = 1 + Math.floor(rand() * (e + 3));
    probes.push(["message", `m${msgProbe}`]);
    probes.push(["message", `m_never_${e}`]);
    const toolProbe = 1 + Math.floor(rand() * (e + 3));
    probes.push(["tool", `c${toolProbe}`]);
    probes.push(["tool", `c_never_${e}`]);
    for (const [kind, id] of probes) {
      const expected = referenceFindLast(rows, kind, id);
      const actual = kind === "message" ? findLastMessageIndex(rows, id, adapter) : findLastToolIndex(rows, id, adapter);
      if (actual !== expected) {
        mismatch++;
        if (mismatch <= 3) {
          // eslint-disable-next-line no-console
          console.log(`MISMATCH replay=${replay} seed=${seed} after event ${e} probe ${kind}/${id}: index=${actual} scan=${expected} rows=${rows.length}`);
        }
      }
    }
  }
  expect(mismatch).toBe(0);
}

describe("position-indexed lookups — differential parity with backward-scan semantics", () => {
  it("replay mode: lookups agree at every step of randomized folds", () => {
    for (const seed of [11, 222, 3333]) {
      foldAndProbe(true, seed, 260);
    }
  });

  it("live mode: lookups agree at every step of randomized folds", () => {
    for (const seed of [44, 555]) {
      foldAndProbe(false, seed, 200);
    }
  });

  it("long transcripts: deep positions resolve identically past the scan window", () => {
    // dense tool activity pushes target rows well beyond the scan window
    foldAndProbe(true, 777, 600);
  });

  it("self-heals when the rows array is externally mutated in place", () => {
    // Hosts must treat rows arrays as read-only — but the index must degrade
    // to correct answers, never wrong ones, when that contract is violated.
    const rand = rng(999);
    const events = generateEvents(rand, 150);
    let rows: TestRow[] = [];
    for (const ev of events) {
      const out = projectTranscriptEvent(rows, ev, adapter, { replay: true });
      if (out.handled) rows = out.rows;
    }
    // force index construction with a deep probe, then externally replace a
    // row the index knows about — without touching the engine
    const victim = rows.findIndex((r) => r.skeleton.kind === "message");
    expect(victim).toBeGreaterThanOrEqual(0);
    const victimId = (rows[victim]!.skeleton as Extract<TranscriptRowSkeleton, { kind: "message" }>).message.id;
    findLastMessageIndex(rows, victimId, adapter); // index now built
    const impostor: TestRow = {
      skeleton: {
        kind: "message",
        message: { id: "impostor", role: "user", text: "x", streaming: false },
      },
      at: 0,
    };
    rows[victim] = impostor; // contract violation: external in-place mutation
    // the victim id must not resolve to the stale position anymore, and the
    // impostor must be findable — a healed index answers both correctly
    const victimLookup = findLastMessageIndex(rows, victimId, adapter);
    const scanVictim = referenceFindLast(rows, "message", victimId);
    expect(victimLookup).toBe(scanVictim);
    // note: the impostor case is the documented residual — a replacement that
    // introduces a NEW id is invisible until any validation failure triggers
    // rebuild. The length-preserving violation can only be bounded, never
    // fully detected; the test pins the victim lane (stale positive) which
    // the validation does guarantee.
  });

  it("length-changing external mutation triggers rebuild correctness", () => {
    const rand = rng(4242);
    const events = generateEvents(rand, 120);
    let rows: TestRow[] = [];
    for (const ev of events) {
      const out = projectTranscriptEvent(rows, ev, adapter, { replay: true });
      if (out.handled) rows = out.rows;
    }
    const victim = rows.findIndex((r) => r.skeleton.kind === "message");
    const victimId = (rows[victim]!.skeleton as Extract<TranscriptRowSkeleton, { kind: "message" }>).message.id;
    findLastMessageIndex(rows, victimId, adapter); // index built
    // external truncation — length mismatch must force rebuild
    rows.length = Math.max(0, victim - 1);
    const lookup = findLastMessageIndex(rows, victimId, adapter);
    expect(lookup).toBe(referenceFindLast(rows, "message", victimId));
  });
});
