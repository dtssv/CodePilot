import { describe, expect, it } from "vitest";
import {
  compact,
  shouldCompact,
  foldToolResults,
  trimEventsToBudget,
  estimateEventTokens,
  extractPlan,
  liveTranscript,
  compactionGeometry,
  resolveCompactionPolicy,
  midRunCompactPressure,
  serializeEventsForSummary,
  serializeEventsForSummaryWithinBudget,
  hasSummaryStructure,
  DEFAULT_COMPACTION_FRACTION,
  SOFT_COMPACTION_RATIO,
  PROVIDER_INPUT_COMPACTION_RATIO,
  ESTIMATOR_CALIBRATION_RATIO,
  DEFAULT_CHECKPOINT_TOKEN_THRESHOLD,
  HARD_TRIM_RATIO,
} from "@codepilot/context/compaction.js";
import type { Event, ToolResultBlock } from "../src/types.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import { buildProviderMessages } from "@codepilot/agentloop/agent-messages.js";

function makeEvents(): Event[] {
  const events: Event[] = [];
  for (let i = 0; i < 5; i++) {
    events.push({
      type: "message",
      id: `m${i}`,
      role: "user",
      content: [{ type: "text", text: "user prompt " + i + " ".repeat(200) }],
    });
    events.push({
      type: "message",
      id: `a${i}`,
      role: "assistant",
      content: [
        { type: "text", text: "thinking " + "x".repeat(150) },
        { type: "tool_use", id: `tc${i}`, name: "bash", input: { command: "ls" } },
      ],
    });
    const big = "result line\n".repeat(800);
    const r: ToolResultBlock = {
      type: "tool_result",
      toolCallId: `tc${i}`,
      content: big,
    };
    events.push({
      type: "tool_result",
      toolCallId: `tc${i}`,
      name: "bash",
      content: big,
    });
 // Include r to silence unused warning.
    void r;
  }
  return events;
}

describe("shouldCompact", () => {
  it("returns false when below threshold", () => {
    const events = makeEvents();
    const decision = shouldCompact(events, { contextWindow: 10_000_000 });
    expect(decision.shouldCompact).toBe(false);
  });

  it("returns true when above threshold", () => {
    const events = makeEvents();
    const decision = shouldCompact(events, { contextWindow: 10 });
    expect(decision.shouldCompact).toBe(true);
    expect(decision.estimatedTokens).toBeGreaterThan(0);
  });

  it("compacts at the exactly-full window — the boundary is inclusive", () => {
    const events = makeEvents();
    const measure = shouldCompact(events, {
      contextWindow: Number.MAX_SAFE_INTEGER,
      estimateTokens: () => 100,
    });
    expect(measure.shouldCompact).toBe(false);
    const decision = shouldCompact(events, {
      contextWindow: measure.estimatedTokens,
      estimateTokens: () => 100,
    });
    expect(decision.estimatedTokens).toBe(measure.estimatedTokens);
    expect(decision.shouldCompact).toBe(true);
    expect(decision.reason).toContain(">= window");
  });
});

describe("foldToolResults", () => {
  it("folds old tool results but keeps recent", () => {
    const events = makeEvents();
    const before = events.filter((e) => e.type === "tool_result");
    expect(before.length).toBe(5);
    const { events: folded, foldedCount } = foldToolResults(events, {
      keepRecentMessages: 4,
    });
    expect(foldedCount).toBeGreaterThan(0);
    const after = folded.filter((e) => e.type === "tool_result");
 // Older results become fold stubs; the most recent keepRecent stay verbatim.
    const stubCount = after.filter(
      (e) => e.type === "tool_result" && e.content.startsWith("[folded tool_result"),
    ).length;
    expect(stubCount).toBeGreaterThan(0);
    expect(stubCount).toBeLessThan(after.length);
  });

  it("does not fold when transcript is small", () => {
    const events = makeEvents().slice(0, 2);
    const { foldedCount } = foldToolResults(events, { keepRecentMessages: 8 });
    expect(foldedCount).toBe(0);
  });

  it("stubMemo freezes folded wording across turns for prompt-cache stability", () => {
    const events: Event[] = [];
    for (let i = 0; i < 12; i++) {
      events.push({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: "p" + i }],
      });
      events.push({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "tool_use", id: `tc${i}`, name: "bash", input: { command: "ls" } }],
      });
      events.push({
        type: "tool_result",
        toolCallId: `tc${i}`,
        name: "bash",
        content: "payload-" + i + "-".repeat(200),
      });
    }
    const memo = new Map<string, string>();
    const first = foldToolResults(events, {
      keepRecentMessages: 4,
      maxUnfoldedToolResults: 3,
      stubMemo: memo,
    });
    const firstFolded = first.events.filter(
      (e): e is Event & { type: "tool_result" } =>
        e.type === "tool_result" && e.content.startsWith("[folded tool_result"),
    );
    expect(firstFolded.length).toBeGreaterThan(0);
    expect(memo.size).toBe(firstFolded.length);
    // Poison the memo entry for the oldest folded id — a second fold must
    // reuse the frozen stub, not re-summarise from the full body.
    const oldestId = firstFolded[0]!.toolCallId;
    const frozen = memo.get(oldestId)!;
    memo.set(oldestId, frozen + "\nFROZEN");
    const second = foldToolResults(events, {
      keepRecentMessages: 4,
      maxUnfoldedToolResults: 3,
      stubMemo: memo,
    });
    const again = second.events.find(
      (e): e is Event & { type: "tool_result" } =>
        e.type === "tool_result" && e.toolCallId === oldestId,
    );
    expect(again?.content).toBe(frozen + "\nFROZEN");
  });

  it("rolling window folds numerous small old results the size gate would skip", () => {
    // Twelve user/assistant/result triples, each result tiny (< minChars) so
    // the size-based pass folds nothing. The rolling window (cap 3) should
    // still fold the oldest small results down to 3 unfolded, independent of
    // the token budget.
    const events: Event[] = [];
    for (let i = 0; i < 12; i++) {
      events.push({ type: "message", id: `u${i}`, role: "user", content: [{ type: "text", text: "p" + i }] });
      events.push({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "tool_use", id: `tc${i}`, name: "bash", input: { command: "ls" } }],
      });
      events.push({ type: "tool_result", toolCallId: `tc${i}`, name: "bash", content: "small ok" });
    }
    // Baseline: size gate alone folds nothing (all results are tiny).
    const sizeOnly = foldToolResults(events, { keepRecentMessages: 4 });
    expect(sizeOnly.foldedCount).toBe(0);
    // With the rolling cap, oldest small results fold down to the cap. The cap
    // bounds the OLD backlog (before the keep window); recent results stay.
    const rolled = foldToolResults(events, { keepRecentMessages: 4, maxUnfoldedToolResults: 3 });
    expect(rolled.foldedCount).toBeGreaterThan(0);
    const folded = rolled.events.filter(
      (e) => e.type === "tool_result" && e.content.startsWith("[folded tool_result"),
    );
    // 12 results total; 4-message keep window protects the recent ones, and
    // the cap keeps 3 of the remaining old ones unfolded — so some are folded.
    expect(folded.length).toBeGreaterThanOrEqual(1);
    // Raising the cap above the old-backlog size folds nothing extra.
    const loose = foldToolResults(events, { keepRecentMessages: 4, maxUnfoldedToolResults: 100 });
    expect(loose.foldedCount).toBe(0);
  });

  it("never folds large results in a transcript shorter than keepRecentMessages", () => {
 // One user prompt + one assistant turn with big reads: nothing is old yet.
    const events = makeEvents().slice(0, 3);
    const { foldedCount } = foldToolResults(events, { keepRecentMessages: 8, minChars: 160 });
    expect(foldedCount).toBe(0);
  });

  it("never folds the latest tool batch the model has not seen yet", () => {
    const events = makeEvents();
    const { events: folded } = foldToolResults(events, { keepRecentMessages: 1, minChars: 160 });
    const last = folded[folded.length - 1]!;
    expect(last.type === "tool_result" && last.content.startsWith("[folded")).toBe(false);
  });

  it("fold stub forbids re-calling the same tool and points at read_artifact", () => {
    const events = makeEvents();
 // Attach an artifactRef so the stub must mention it.
    for (const e of events) {
      if (e.type === "tool_result") e.artifactRef = "art_deadbeef";
    }
    const { events: folded } = foldToolResults(events, { keepRecentMessages: 2 });
    const stub = folded.find(
      (e) => e.type === "tool_result" && e.content.startsWith("[folded tool_result"),
    );
    expect(stub && stub.type === "tool_result" ? stub.content : "").toMatch(/do NOT re-call/);
    expect(stub && stub.type === "tool_result" ? stub.content : "").toMatch(/read_artifact/);
    expect(stub && stub.type === "tool_result" ? stub.content : "").toMatch(/art_deadbeef/);
  });

  it("defers read_file results until only reads are left to fold", () => {
 // Interleave bash + read_file results old enough to be folded.
    const events: Event[] = [];
    for (let i = 0; i < 4; i++) {
      events.push({
        type: "message",
        id: `m${i}`,
        role: "user",
        content: [{ type: "text", text: "prompt " + i }],
      });
      events.push({
        type: "tool_result",
        toolCallId: `b${i}`,
        name: "bash",
        content: "bash output\n".repeat(300), // >1200 chars → foldable
      });
      events.push({
        type: "tool_result",
        toolCallId: `r${i}`,
        name: "read_file",
        content: "file body\n".repeat(300), // >1200 chars → foldable but deferred
      });
    }
    const { events: folded, foldedCount } = foldToolResults(events, { keepRecentMessages: 1 });
 // Only bash results folded; every read_file body survived verbatim.
    expect(foldedCount).toBeGreaterThan(0);
    const foldedNames = folded
      .filter((e) => e.type === "tool_result" && e.content.startsWith("[folded tool_result"))
      .map((e) => (e.type === "tool_result" ? e.name : ""));
    expect(foldedNames).not.toContain("read_file");
    expect(foldedNames).toContain("bash");
    const reads = folded.filter((e) => e.type === "tool_result" && e.name === "read_file");
    expect(reads.every((e) => e.type === "tool_result" && e.content.startsWith("file body"))).toBe(true);
  });

  it("folds read_file too when nothing else qualifies", () => {
    const events: Event[] = [];
    for (let i = 0; i < 4; i++) {
      events.push({
        type: "message",
        id: `m${i}`,
        role: "user",
        content: [{ type: "text", text: "prompt " + i }],
      });
      events.push({
        type: "tool_result",
        toolCallId: `r${i}`,
        name: "read_file",
        content: "file body\n".repeat(300),
      });
    }
    const { foldedCount } = foldToolResults(events, { keepRecentMessages: 1 });
    expect(foldedCount).toBeGreaterThan(0);
  });

  // Provenance tagging (anti-hallucination): a folded tool_result stub carries
  // a credibility tag so a later summary (or the model) can tell a tool-verified
  // fact from an external/action/error result.
  function foldTagFor(toolName: string, isError = false): string {
    const events: Event[] = [];
    for (let i = 0; i < 4; i++) {
      events.push({ type: "message", id: `m${toolName}${i}`, role: "user", content: [{ type: "text", text: "prompt " + i }] });
      events.push({
        type: "tool_result",
        toolCallId: `r${toolName}${i}`,
        name: toolName,
        content: "output body\n".repeat(300),
        ...(isError ? { isError: true } : {}),
      });
    }
    const { events: folded } = foldToolResults(events, { keepRecentMessages: 1 });
    const stub = folded.find(
      (e) => e.type === "tool_result" && e.content.startsWith("[folded tool_result"),
    ) as Extract<Event, { type: "tool_result" }> | undefined;
    expect(stub, `expected a fold stub for ${toolName}`).toBeTruthy();
    return stub!.content;
  }

  it("tags a folded read/search result as VERIFIED", () => {
    for (const t of ["read_file", "grep", "glob", "ls", "diagnostics", "lsp_navigate"]) {
      expect(foldTagFor(t)).toContain("[VERIFIED via tool output]");
    }
  });

  it("tags a folded web result as EXTERNAL (verify before citing)", () => {
    for (const t of ["web_fetch", "web_search"]) {
      expect(foldTagFor(t)).toContain("[EXTERNAL — verify before citing]");
    }
  });

  it("tags a folded mutating/exec result as ACTION, not a fact", () => {
    for (const t of ["bash", "write_file", "edit_file"]) {
      expect(foldTagFor(t)).toContain("[ACTION]");
    }
  });

  it("tags a folded error result as ERROR regardless of tool", () => {
    // An errored read_file must NOT be tagged VERIFIED — a failed observation
    // is not ground truth.
    const tag = foldTagFor("read_file", true);
    expect(tag).toContain("[ERROR]");
    expect(tag).not.toContain("[VERIFIED via tool output]");
  });
});

describe("compact (without summariser)", () => {
  it("returns input unchanged when below threshold", async () => {
    const events = makeEvents();
    const r = await compact(events, { contextWindow: 10_000_000 });
    expect(r.events).toBe(events);
    expect(r.summary).toBe("");
  });

  it("hard-trims when over budget even without a summariser", async () => {
    const events = makeEvents();
    const before = estimateEventTokens(events, (s) => Math.ceil(s.length / 4));
    const r = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: (s) => Math.ceil(s.length / 4),
    });
    const after = estimateEventTokens(r.events, (s) => Math.ceil(s.length / 4));
    // May slightly exceed a tiny budget when only the protected tail remains;
    // the guarantee is a large reduction + semantic handoff, not byte-perfect.
    expect(after).toBeLessThanOrEqual(2_000);
    expect(after).toBeLessThan(before * 0.4);
    expect(r.events.some((e) => e.type === "compaction")).toBe(true);
  });

  it("force=true still shrinks when local estimate is under the trigger", async () => {
    const events = makeEvents();
    const est = (s: string) => Math.ceil(s.length / 4);
    const before = estimateEventTokens(events, est);
    // Trigger far above local estimate — without force this would no-op.
    const r = await compact(events, {
      contextWindow: before * 10,
      force: true,
      keepRecentMessages: 2,
      estimateTokens: est,
    });
    const after = estimateEventTokens(r.events, est);
    expect(after).toBeLessThan(before);
    expect(r.events).not.toBe(events);
  });
});

describe("compact (summary failure attribution)", () => {
  const structured = (text: string): string =>
    `${text}\n\n## Goals\n- x\n\n## Concepts\n- (none)\n\n## Key files\n- (none)\n\n## Errors\n- (none)\n\n## Done\n- (none)\n\n## Pending\n- (none)\n\n## Current\n- (none)\n\n## Up next\n- (none)\n\n## Critical\n- (none)`;

  function throwingSummariser(message: string): ChatProvider {
    return {
      name: "throwing",
      defaultModel: "m",
      smallModel: "s",
      async *stream() {
        yield { kind: "error", message };
        throw new Error(message);
      },
    } as unknown as ChatProvider;
  }

  function fakeSummariser(text: string): ChatProvider {
    return {
      name: "fake",
      defaultModel: "m",
      smallModel: "s",
      async *stream() {
        yield { kind: "text_delta", messageId: "m", text };
        yield { kind: "done", finishReason: "stop" };
      },
    } as ChatProvider;
  }

  it("proactive compaction aborts entirely on a summariser error, preserving the original history", async () => {
    const events = makeEvents();
    const est = (s: string) => Math.ceil(s.length / 4);
    const r = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      summariser: throwingSummariser("small model 500"),
      summaryModel: "s",
    });
    expect(r.summaryFailure).toEqual({
      cause: "error",
      detail: "small model 500",
      outcome: "aborted",
    });
    // Nothing applied: the transcript is byte-identical, no hard trim, no fold.
    expect(r.events).toEqual(events);
    expect(r.foldedCount).toBe(0);
    expect(r.droppedRange).toBeUndefined();
  });

  it("forced compaction falls through to hard trim with error evidence", async () => {
    const events = makeEvents();
    const est = (s: string) => Math.ceil(s.length / 4);
    const before = estimateEventTokens(events, est);
    const r = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      summariser: throwingSummariser("small model 500"),
      summaryModel: "s",
      force: true,
    });
    expect(r.summaryFailure?.cause).toBe("error");
    expect(r.summaryFailure?.outcome).toBe("hard-trim-fallback");
    // Degraded but unstuck: hard trim still guarantees the shrink.
    expect(estimateEventTokens(r.events, est)).toBeLessThan(before);
  });

  it("degenerate non-shrinking summary carries degenerate evidence", async () => {
    const events = makeEvents();
    const est = (s: string) => Math.ceil(s.length / 4);
    const r = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      summariser: fakeSummariser(structured("bloat ".repeat(5000))),
      summaryModel: "s",
    });
    expect(r.summaryFailure?.cause).toBe("degenerate");
    expect(r.summaryFailure?.outcome).toBe("hard-trim-fallback");
  });

  it("a clean summarisation carries no failure evidence", async () => {
    const events = makeEvents();
    const est = (s: string) => Math.ceil(s.length / 4);
    const r = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      summariser: fakeSummariser(structured("tiny handoff")),
      summaryModel: "s",
    });
    expect(r.summaryFailure).toBeUndefined();
  });
});

describe("compact (summariser forward-progress gate)", () => {
  const structured = (text: string): string =>
    `${text}\n\n## Goals\n- x\n\n## Concepts\n- (none)\n\n## Key files\n- (none)\n\n## Errors\n- (none)\n\n## Done\n- (none)\n\n## Pending\n- (none)\n\n## Current\n- (none)\n\n## Up next\n- (none)\n\n## Critical\n- (none)`;

  // A fake summariser that returns a fixed text, regardless of input.
  function fakeSummariser(text: string): ChatProvider {
    return {
      name: "fake",
      defaultModel: "m",
      smallModel: "s",
      async *stream() {
        yield { kind: "text_delta", messageId: "m", text };
        yield { kind: "done", finishReason: "stop" };
      },
    } as ChatProvider;
  }

  it("adopts a summary that genuinely shrinks the dropped history", async () => {
    const events = makeEvents();
    const est = (s: string) => Math.ceil(s.length / 4);
    const before = estimateEventTokens(events, est);
    // Tight budget forces Pass 2 (model summary). The tiny summary genuinely
    // shrinks the dropped range, so the gate adopts it.
    const r = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      summariser: fakeSummariser(structured("tiny handoff summary")),
      summaryModel: "s",
    });
    // The summary was adopted: the compaction event begins with our text.
    // (Pass 3 may append its own handoff on top of an already-shrunk range;
    // the adopted Pass-2 summary is always the prefix.)
    const handoff = r.events.find((e) => e.type === "compaction");
    const adopted =
      handoff && handoff.type === "compaction" ? handoff.summary : "";
    expect(adopted.startsWith("tiny handoff summary")).toBe(true);
    expect(r.summary).toBe(structured("tiny handoff summary"));
    const after = estimateEventTokens(r.events, est);
    expect(after).toBeLessThan(before);
  });

  it("discards a degenerate non-shrinking summary and lets Pass 3 hard-trim fit", async () => {
    const events = makeEvents();
    const est = (s: string) => Math.ceil(s.length / 4);
    const before = estimateEventTokens(events, est);
    // The summary is larger than the dropped history it would replace — a
    // degenerate small model restating/echoing its input. The gate must reject
    // it so compaction is never a no-op or regression.
    const bloated = structured("bloat ".repeat(5000));
    const r = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      summariser: fakeSummariser(bloated),
      summaryModel: "s",
    });
    // The bloated summary was NOT adopted.
    const handoff = r.events.find((e) => e.type === "compaction");
    const adoptedSummary =
      handoff && handoff.type === "compaction" ? handoff.summary : "";
    expect(adoptedSummary).not.toBe(bloated);
    expect(r.summary).not.toBe(bloated);
    // Pass 3 still guarantees we fit under budget (large reduction).
    const after = estimateEventTokens(r.events, est);
    expect(after).toBeLessThanOrEqual(2_000);
    expect(after).toBeLessThan(before * 0.4);
  });

  it("caps the summary request output tokens", async () => {
    const events = makeEvents();
    const est = (s: string) => Math.ceil(s.length / 4);
    const seen: { maxTokens?: number }[] = [];
    const recording: ChatProvider = {
      name: "fake",
      defaultModel: "m",
      smallModel: "s",
      async *stream(opts: { maxTokens?: number }) {
        seen.push({ maxTokens: opts.maxTokens });
        yield { kind: "text_delta", messageId: "m", text: structured("tiny handoff summary") };
        yield { kind: "done", finishReason: "stop" };
      },
    } as unknown as ChatProvider;
    await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      summariser: recording,
      summaryModel: "s",
    });
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.maxTokens).toBeTypeOf("number");
      expect(call.maxTokens!).toBeGreaterThanOrEqual(1_024);
      expect(call.maxTokens!).toBeLessThanOrEqual(8_192);
    }
  });
});

describe("trimEventsToBudget", () => {
  it("drops oldest turns until near the hard budget", () => {
    const events = makeEvents();
    const before = estimateEventTokens(events, (s) => Math.ceil(s.length / 4));
    const { events: trimmed, trimmed: did } = trimEventsToBudget(events, 2_000, {
      keepRecentMessages: 2,
      estimateTokens: (s) => Math.ceil(s.length / 4),
    });
    expect(did).toBe(true);
    const after = estimateEventTokens(trimmed, (s) => Math.ceil(s.length / 4));
    expect(after).toBeLessThanOrEqual(2_000);
    expect(after).toBeLessThan(before * 0.4);
    const handoff = trimmed.find((e) => e.type === "compaction");
    expect(handoff && handoff.type === "compaction" ? handoff.summary : "").toMatch(
      /## Goals|HANDOFF|## Done|## Pending|## Current/,
    );
  });

  it("preserves plan + last user request in a semantic handoff", () => {
    const events: Event[] = [
      {
        type: "plan",
        steps: [
          { id: "s1", title: "build HUD", status: "completed" },
          { id: "s2", title: "wire physics", status: "in_progress" },
        ],
      },
      {
        type: "message",
        id: "u0",
        role: "user",
        content: [{ type: "text", text: "Clone the GIF racing game into /tmp/race" }],
      },
      {
        type: "tool_call",
        id: "c0",
        name: "write_file",
        input: { path: "/tmp/race/index.html" },
      },
      {
        type: "tool_result",
        toolCallId: "c0",
        name: "write_file",
        content: "ok\n".repeat(2000),
      },
    ];
    for (let i = 1; i < 8; i++) {
      events.push({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: `note ${i} ` + "padding ".repeat(40) }],
      });
      events.push({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "text", text: `work ${i} ` + "padding ".repeat(40) }],
      });
      events.push({
        type: "tool_result",
        toolCallId: `t${i}`,
        name: "bash",
        content: "log line\n".repeat(400),
      });
    }
    events.push({
      type: "message",
      id: "u_final",
      role: "user",
      content: [{ type: "text", text: "Keep going on wire physics — do not restart" }],
    });
    const { events: trimmed } = trimEventsToBudget(events, 800, {
      keepRecentMessages: 4,
      estimateTokens: (s) => Math.ceil(s.length / 4),
    });
    const plan = extractPlan(trimmed);
    expect(plan?.some((s) => s.id === "s2")).toBe(true);
    const lastUser = [...trimmed].reverse().find(
      (e) => e.type === "message" && e.role === "user",
    );
    expect(lastUser && lastUser.type === "message" ? lastUser.content[0] : null).toMatchObject({
      type: "text",
      text: "Keep going on wire physics — do not restart",
    });
    const handoff = trimmed.find((e) => e.type === "compaction");
    expect(handoff && handoff.type === "compaction" ? handoff.summary : "").toMatch(
      /## Goals|## Done|## Pending|## Current|## Critical|HANDOFF/,
    );
  });

  it("does not truncate the latest user message when shrinking payloads", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "u",
        role: "user",
        content: [{ type: "text", text: "MUST_KEEP_THIS_REQUIREMENT verbatim please" }],
      },
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "bash",
        content: "noise\n".repeat(5000),
      },
    ];
    const { events: trimmed } = trimEventsToBudget(events, 400, {
      keepRecentMessages: 2,
      estimateTokens: (s) => Math.ceil(s.length / 4),
    });
    const user = trimmed.find((e) => e.type === "message" && e.role === "user");
    const text =
      user && user.type === "message" && user.content[0]?.type === "text"
        ? user.content[0].text
        : "";
    expect(text).toContain("MUST_KEEP_THIS_REQUIREMENT");
  });

  it("keeps a PINNED old message verbatim even when its turn is dropped", () => {
    // An old user message, far outside the recent window, carries the anchor.
    // Normal trimming would drop it into the summary; the pin must carry it
    // forward verbatim instead.
    const anchor = "ANCHORED_CONSTRAINT: never use the network";
    const events: Event[] = [
      {
        type: "message",
        id: "pinned_u",
        role: "user",
        pinned: true,
        content: [{ type: "text", text: anchor }],
      },
    ];
    // Pile on many later turns so the pinned one is well outside keepRecent.
    for (let i = 0; i < 10; i++) {
      events.push({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: `later note ${i} ` + "pad ".repeat(60) }],
      });
      events.push({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "text", text: `work ${i} ` + "pad ".repeat(60) }],
      });
      events.push({
        type: "tool_result",
        toolCallId: `t${i}`,
        name: "bash",
        content: "log\n".repeat(400),
      });
    }
    events.push({
      type: "message",
      id: "u_final",
      role: "user",
      content: [{ type: "text", text: "continue" }],
    });

    const { events: trimmed } = trimEventsToBudget(events, 600, {
      keepRecentMessages: 2,
      estimateTokens: (s) => Math.ceil(s.length / 4),
    });

    // The pinned message survives as a real message event with its exact text —
    // not just paraphrased inside the handoff summary.
    const survived = trimmed.find(
      (e) => e.type === "message" && e.id === "pinned_u",
    );
    expect(survived && survived.type === "message" ? survived.content[0] : null).toMatchObject({
      type: "text",
      text: anchor,
    });
    expect(survived && survived.type === "message" ? survived.pinned : false).toBe(true);
  });
});

describe("buildProviderMessages hardBudget", () => {
  it("never returns a transcript over the hard budget", () => {
    const history: Event[] = [];
    for (let i = 0; i < 20; i++) {
      history.push({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: "user " + "x".repeat(800) }],
      });
      history.push({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "text", text: "asst " + "y".repeat(800) }],
      });
      history.push({
        type: "tool_result",
        toolCallId: `t${i}`,
        name: "bash",
        content: "out\n".repeat(400),
      });
    }
    const msgs = buildProviderMessages(history, [], "hi", undefined, {
      contextBudget: 50_000,
      hardBudget: 2_000,
    });
    // Rough char/4 estimate of serialised provider content.
    let chars = 0;
    for (const m of msgs) {
      for (const b of m.content) {
        if (b.type === "text") chars += b.text.length;
        else if (b.type === "tool_result") chars += b.content.length;
        else chars += JSON.stringify(b).length;
      }
    }
    expect(Math.ceil(chars / 4)).toBeLessThan(8_000);
  });
});

describe("estimateEventTokens", () => {
  it("counts text length roughly", () => {
    const tokens = estimateEventTokens(
      [{ type: "message", id: "m", role: "user", content: [{ type: "text", text: "x".repeat(400) }] }],
      (s) => Math.ceil(s.length / 4)
    );
    expect(tokens).toBeGreaterThan(0);
  });

  it("excludes reasoning (not sent to the provider)", () => {
    const est = (s: string) => Math.ceil(s.length / 4);
    const textOnly = estimateEventTokens(
      [{ type: "message", id: "a", role: "assistant", content: [{ type: "text", text: "hello" }] }],
      est,
    );
    const withReasoning = estimateEventTokens(
      [
        {
          type: "message",
          id: "b",
          role: "assistant",
          content: [
            { type: "reasoning", text: "x".repeat(40_000) },
            { type: "text", text: "hello" },
          ],
        },
      ],
      est,
    );
    expect(withReasoning).toBe(textOnly);
  });
});

describe("extractPlan", () => {
  it("returns the latest plan", () => {
    const events: Event[] = [
      { type: "plan", steps: [{ id: "1", title: "old", status: "completed" }] },
      { type: "plan", steps: [{ id: "2", title: "current", status: "in_progress" }] },
    ];
    const plan = extractPlan(events);
    expect(plan?.[0]?.id).toBe("2");
  });
  it("returns undefined when no plan", () => {
    expect(extractPlan([])).toBeUndefined();
  });
});

describe("liveTranscript", () => {
  it("keeps the full log until a summary compaction, then starts there", () => {
    const early: Event = { type: "message", id: "u0", role: "user", content: [{ type: "text", text: "design" }] };
    const kept: Event = { type: "message", id: "u8", role: "user", content: [{ type: "text", text: "recent" }] };
    const compact: Event = { type: "compaction", kind: "summary", summary: "earlier", keepFrom: 1 };
    const later: Event = { type: "message", id: "u9", role: "user", content: [{ type: "text", text: "after" }] };
    const live = liveTranscript([early, kept, compact, later]);
    expect(live).toEqual([compact, kept, later]);
  });
});

describe("compactionGeometry", () => {
  it("derives hard/soft triggers from the window and default fraction", () => {
    const g = compactionGeometry({ window: 200_000, maxOutputTokens: 8_192 });
    expect(g.fraction).toBe(DEFAULT_COMPACTION_FRACTION);
    expect(g.outputReserve).toBe(8_192);
    expect(g.hardUsable).toBe(200_000 - 8_192);
    // hardTrigger = min(hardUsable, floor(window * fraction))
    expect(g.hardTrigger).toBe(Math.min(200_000 - 8_192, Math.floor(200_000 * DEFAULT_COMPACTION_FRACTION)));
    // 200k window: lead = min(60k, 200k × 0.3) = 60k exactly.
    expect(g.softTrigger).toBe(Math.max(Math.floor(g.hardTrigger / 2), g.hardTrigger - 60_000));
    expect(g.softTrigger).toBeLessThan(g.hardTrigger);
  });

  it("precompute lead is window-independent on large windows and share-capped on small ones", () => {
    const big = compactionGeometry({ window: 1_000_000, maxOutputTokens: 8_192 });
    // 1M window: lead pinned at the fixed 60k, not a window fraction.
    expect(big.hardTrigger - big.softTrigger).toBe(60_000);
    const mid = compactionGeometry({ window: 100_000, maxOutputTokens: 8_192 });
    // 100k window: lead = 100k × 0.3 = 30k.
    expect(mid.hardTrigger - mid.softTrigger).toBe(30_000);
    const tiny = compactionGeometry({ window: 16_000, maxOutputTokens: 8_192 });
    // Tiny window degenerate case: the soft trigger never drops below half the hard one.
    expect(tiny.softTrigger).toBeGreaterThanOrEqual(Math.floor(tiny.hardTrigger / 2));
    expect(tiny.softTrigger).toBeLessThan(tiny.hardTrigger);
  });

  it("honours a config threshold override and reserves maxTokens over the model default", () => {
    const g = compactionGeometry({
      window: 100_000,
      thresholdFraction: 0.8,
      maxTokens: 16_000,
      maxOutputTokens: 4_096,
    });
    expect(g.fraction).toBe(0.8);
    expect(g.outputReserve).toBe(16_000); // maxTokens wins over maxOutputTokens
    expect(g.hardTrigger).toBe(Math.min(100_000 - 16_000, Math.floor(100_000 * 0.8)));
  });

  it("floors the usable window so a tiny window still leaves room", () => {
    const g = compactionGeometry({ window: 5_000, maxOutputTokens: 8_192 });
    // window - reserve would go negative; clamp to the 4000 floor.
    expect(g.hardUsable).toBe(4_000);
    expect(g.hardTrigger).toBeLessThanOrEqual(g.hardUsable);
  });
});

describe("resolveCompactionPolicy", () => {
  it("bundles geometry with shared coefficients in one place", () => {
    const p = resolveCompactionPolicy({ window: 200_000, maxOutputTokens: 8_192 });
    expect(p.hardTrigger).toBe(p.geometry.hardTrigger);
    expect(p.softTrigger).toBe(p.geometry.softTrigger);
    expect(p.calibrationRatio).toBe(ESTIMATOR_CALIBRATION_RATIO);
    expect(p.providerInputRatio).toBe(PROVIDER_INPUT_COMPACTION_RATIO);
    expect(p.hardTrimRatio).toBe(HARD_TRIM_RATIO);
    expect(p.checkpointTokenThreshold).toBe(DEFAULT_CHECKPOINT_TOKEN_THRESHOLD);
  });

  it("honours an override checkpoint threshold", () => {
    const p = resolveCompactionPolicy({
      window: 100_000,
      checkpointTokenThreshold: 50_000,
    });
    expect(p.checkpointTokenThreshold).toBe(50_000);
  });
});

describe("midRunCompactPressure", () => {
  const window = 200_000;
  const hardTrigger = compactionGeometry({
    window,
    maxOutputTokens: 32_000,
  }).hardTrigger; // ~168k

  it("does not fire on ~95k provider input (the old double-count bug)", () => {
    // Previously: autoTrigger=min(hardBudget≈107k, hardTrigger) then usage vs
    // 0.9*autoTrigger ≈ 96k — falsely fired. Correct: usage vs window*0.9=180k.
    expect(
      midRunCompactPressure({
        transcriptTokens: 40_000,
        lastInputTokens: 94_828,
        hardTrigger,
        contextWindow: window,
      }),
    ).toBe(false);
  });

  it("fires when provider input reaches window × 0.9", () => {
    const threshold = Math.floor(window * PROVIDER_INPUT_COMPACTION_RATIO);
    expect(
      midRunCompactPressure({
        transcriptTokens: 10_000,
        lastInputTokens: threshold,
        hardTrigger,
        contextWindow: window,
      }),
    ).toBe(true);
  });

  it("fires when transcript alone reaches hardTrigger", () => {
    expect(
      midRunCompactPressure({
        transcriptTokens: hardTrigger,
        lastInputTokens: 0,
        hardTrigger,
        contextWindow: window,
      }),
    ).toBe(true);
  });
});

describe("serializeEventsForSummary — industry stubs", () => {
  it("keeps a bounded head of successful read_file bodies plus the path", () => {
    const code = "export function foo() {\n  return 1;\n}\n".repeat(80);
    const events: Event[] = [
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "c1",
            name: "read_file",
            input: { path: "packages/core/src/foo.ts" },
          },
        ],
      },
      {
        type: "tool_result",
        toolCallId: "c1",
        name: "read_file",
        content: code,
      },
    ];
    const text = serializeEventsForSummary(events);
    expect(text).toContain('target="packages/core/src/foo.ts"');
    // Bounded head survives (the summariser can cite verified content)…
    expect(text).toContain("export function foo");
    // …but the full body does not — the cap marks truncation with an ellipsis.
    expect(text).toContain("…");
    expect(text.length).toBeLessThan(code.length);
  });

  it("keeps a short head for error tool results", () => {
    const events: Event[] = [
      {
        type: "tool_result",
        toolCallId: "e1",
        name: "bash",
        isError: true,
        content: "Error: ENOENT: no such file or directory, open '/tmp/missing'\n" + "x".repeat(500),
      },
    ];
    const text = serializeEventsForSummary(events);
    expect(text).toContain("RESULT bash (error)");
    expect(text).toContain("ENOENT");
    expect(text.length).toBeLessThan(600);
  });
});


describe("summariser input budget and structure", () => {
  it("degrades transcript detail until the serialized input fits the budget", () => {
    const events: Event[] = [
      { type: "message", id: "u1", role: "user", content: [{ type: "text", text: `need ${"u".repeat(1_000)}` }] },
      { type: "message", id: "a1", role: "assistant", content: [{ type: "text", text: `answer ${"a".repeat(8_000)}` }] },
      { type: "tool_result", toolCallId: "t1", name: "read_file", content: "x".repeat(8_000) },
    ];
    const est = (text: string) => Math.ceil(text.length / 4);
    const text = serializeEventsForSummaryWithinBudget(events, 600, est);
    expect(est(text)).toBeLessThanOrEqual(600);
    expect(text).toContain("USER:");
    expect(text).not.toContain("ASSISTANT:");
    expect(text).toContain("RESULT read_file (omitted)");

    const crowded: Event[] = Array.from({ length: 12 }, (_, i) => ({
      type: "message",
      id: `u${i}`,
      role: "user",
      content: [{ type: "text", text: `u${i} ${"x".repeat(1_000)}` }],
    }));
    const suffix = serializeEventsForSummaryWithinBudget(crowded, 700, est);
    expect(suffix).toContain("oldest events omitted");
    expect(est(suffix)).toBeLessThanOrEqual(700);
  });

  it("fails closed when even the most degraded transcript exceeds the budget", () => {
    const events: Event[] = Array.from({ length: 8 }, (_, i) => ({
      type: "message",
      id: `u${i}`,
      role: "user",
      content: [{ type: "text", text: "u".repeat(4_000) }],
    }));
    const est = (text: string) => Math.ceil(text.length / 4);
    expect(() => serializeEventsForSummaryWithinBudget(events, 1, est)).toThrow(/token budget/);
  });

  it("accepts only summaries carrying the fixed handoff structure", () => {
    expect(hasSummaryStructure("")).toBe(false);
    expect(hasSummaryStructure("a useful but unstructured handoff")).toBe(false);
    const structured = [
      "## Goals",
      "## Concepts",
      "## Key files",
      "## Errors",
      "## Done",
      "## Pending",
      "## Current",
    ].join("\n- x\n\n");
    expect(hasSummaryStructure(structured)).toBe(true);
  });
});
