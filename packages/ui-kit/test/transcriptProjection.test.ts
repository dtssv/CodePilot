import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts";
import {
  domTranscriptProjectionPolicy,
  projectTranscriptEvent,
  terminalTranscriptProjectionPolicy,
  upsertSubagentRun,
  type SubagentRunSkeleton,
  type TranscriptProjectionAdapter,
  type TranscriptProjectionPolicy,
  type TranscriptRowSkeleton,
} from "../src/index.js";

type TestRow = { skeleton: TranscriptRowSkeleton; at: number };

function adapterFor(policy: TranscriptProjectionPolicy): TranscriptProjectionAdapter<TestRow> {
  return {
    policy,
    toSkeleton: (row) => row.skeleton,
    fromSkeleton: (skeleton, context) => ({ skeleton, at: context.at }),
  };
}

const terminal = adapterFor(terminalTranscriptProjectionPolicy);
const dom = adapterFor(domTranscriptProjectionPolicy);

function project(rows: TestRow[], event: Event, adapter = terminal, replay = false) {
  const out = projectTranscriptEvent(rows, event, adapter, { replay });
  if (!out.handled) throw new Error(`event not handled: ${event.type}`);
  return out;
}

function skeletons(rows: TestRow[]): TranscriptRowSkeleton[] {
  return rows.map((row) => row.skeleton);
}

function messageEvent(id: string, role: "user" | "assistant", text: string): Event {
  return {
    type: "message",
    id,
    role,
    content: text ? [{ type: "text", text }] : [],
  } as Event;
}

describe("transcript projection message folding", () => {
  it("upserts user messages and folds same-id assistant deltas into the terminal message", () => {
    let rows: TestRow[] = [];
    rows = project(rows, messageEvent("u1", "user", "draft")).rows;
    rows = project(rows, messageEvent("u1", "user", "final prompt")).rows;
    expect(skeletons(rows)).toEqual([
      {
        kind: "message",
        message: expect.objectContaining({
          id: "u1",
          role: "user",
          text: "final prompt",
        }),
      },
    ]);

    rows = project(rows, {
      type: "message_delta",
      messageId: "a1",
      delta: { type: "reasoning", text: "think " },
    } as Event).rows;
    rows = project(rows, {
      type: "message_delta",
      messageId: "a1",
      delta: { type: "text", text: "partial" },
    } as Event).rows;
    rows = project(rows, messageEvent("a1", "assistant", "")).rows;

    const assistant = skeletons(rows).find((row) => row.kind === "message" && row.message.id === "a1");
    expect(assistant).toMatchObject({
      kind: "message",
      message: {
        id: "a1",
        role: "assistant",
        text: "partial",
        reasoning: "think ",
        streaming: false,
      },
    });
  });

  it("ignores deltas that arrive after the terminal message sealed the row", () => {
    let rows: TestRow[] = [];
    rows = project(rows, messageEvent("a1", "assistant", "final answer")).rows;
    rows = project(rows, {
      type: "message_delta",
      messageId: "a1",
      delta: { type: "text", text: "final answer" },
    } as Event).rows;
    rows = project(rows, {
      type: "message_delta",
      messageId: "a1",
      delta: { type: "reasoning", text: "late reasoning" },
    } as Event).rows;
    const assistant = skeletons(rows).find((row) => row.kind === "message" && row.message.id === "a1");
    expect(assistant).toMatchObject({
      kind: "message",
      message: { text: "final answer", streaming: false },
    });
    expect((assistant as { message: { reasoning?: string } }).message.reasoning).toBeUndefined();
  });

  it("fills a result-only tool row from the assistant message input", () => {
    let rows: TestRow[] = [];
    rows = project(rows, {
      type: "tool_result",
      toolCallId: "t1",
      name: "bash",
      content: "exit_code: 0",
    } as Event).rows;
    rows = project(rows, {
      type: "message",
      id: "a1",
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "bash",
          input: { command: "echo hi" },
        },
      ],
    } as Event).rows;
    const tools = skeletons(rows).filter((row) => row.kind === "tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      kind: "tool",
      tool: {
        id: "t1",
        name: "bash",
        input: { command: "echo hi" },
        status: "ok",
      },
    });
  });

  it("extracts inline tool blocks idempotently when standalone events are absent", () => {
    const event = {
      type: "message",
      id: "a1",
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "read_file",
          input: { path: "a.ts" },
        },
        {
          type: "tool_result",
          toolCallId: "t1",
          name: "read_file",
          content: "done",
        },
      ],
    } as Event;
    let rows = project([], event).rows;
    rows = project(rows, event).rows;
    const tools = skeletons(rows).filter((row) => row.kind === "tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      kind: "tool",
      tool: { id: "t1", name: "read_file", status: "ok", result: "done" },
    });
  });

  it("places a late assistant message before the tool rows it produced", () => {
    const message = {
      type: "message",
      id: "a1",
      role: "assistant",
      content: [
        { type: "reasoning", text: "inspect the file" },
        {
          type: "tool_use",
          id: "t1",
          name: "read_file",
          input: { path: "a.ts" },
        },
      ],
    } as Event;
    let rows: TestRow[] = [];
    rows = project(
      rows,
      {
        type: "tool_call",
        id: "t1",
        name: "read_file",
        input: { path: "a.ts" },
      } as Event,
      terminal,
      true,
    ).rows;
    rows = project(
      rows,
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "read_file",
        content: "done",
      } as Event,
      terminal,
      true,
    ).rows;
    rows = project(rows, message, terminal, true).rows;
    expect(skeletons(rows).map((row) => row.kind)).toEqual(["message", "tool"]);
    expect(skeletons(rows)[0]).toMatchObject({
      kind: "message",
      message: { id: "a1", reasoning: "inspect the file" },
    });

    rows = project(
      rows,
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "read_file",
        content: "done again",
      } as Event,
      terminal,
      true,
    ).rows;
    const tools = skeletons(rows).filter((row) => row.kind === "tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      kind: "tool",
      tool: { id: "t1", result: "done again" },
    });
  });

  it("keeps a live reasoning row ahead of the tools sealed under the same message id", () => {
    let rows: TestRow[] = [];
    rows = project(rows, {
      type: "message_delta",
      messageId: "a1",
      delta: { type: "reasoning", text: "inspect the file" },
    } as Event).rows;
    rows = project(rows, {
      type: "tool_call",
      id: "t1",
      name: "read_file",
      input: { path: "a.ts" },
    } as Event).rows;
    rows = project(rows, {
      type: "message",
      id: "a1",
      role: "assistant",
      content: [
        { type: "reasoning", text: "inspect the file" },
        {
          type: "tool_use",
          id: "t1",
          name: "read_file",
          input: { path: "a.ts" },
        },
      ],
    } as Event).rows;
    expect(skeletons(rows).map((row) => row.kind)).toEqual(["message", "tool"]);
  });
});

describe("transcript projection tool lifecycle", () => {
  it("pairs calls, permissions, live output, and results by tool-call id", () => {
    let rows: TestRow[] = [];
    rows = project(rows, {
      type: "tool_call",
      id: "t1",
      name: "bash",
      input: { command: "ls" },
      ts: 10,
    } as Event).rows;
    rows = project(rows, {
      type: "permission_decision",
      toolCallId: "t1",
      decision: "allow",
      source: "rule",
      scope: "session",
      reason: "matched rule",
    } as Event).rows;
    rows = project(rows, {
      type: "bash_output",
      toolCallId: "t1",
      tail: "a\nb",
      truncated: false,
    } as Event).rows;
    rows = project(rows, {
      type: "tool_result",
      toolCallId: "t1",
      name: "bash",
      content: "ok",
      artifactRef: "artifact_1",
      ts: 20,
    } as Event).rows;

    expect(skeletons(rows)).toEqual([
      {
        kind: "tool",
        tool: expect.objectContaining({
          id: "t1",
          status: "ok",
          result: "ok",
          artifactRef: "artifact_1",
          liveOutput: undefined,
          startedAt: 10,
          finishedAt: 20,
          permission: {
            decision: "allow",
            source: "rule",
            scope: "session",
            reason: "matched rule",
          },
        }),
      },
    ]);
  });

  it("dedupes repeated calls, synthesizes orphan results, and hides memory bookkeeping", () => {
    let rows: TestRow[] = [];
    rows = project(rows, {
      type: "tool_call",
      id: "m1",
      name: "memory_write",
      input: {},
    } as Event).rows;
    rows = project(rows, {
      type: "tool_result",
      toolCallId: "m1",
      name: "memory_write",
      content: "stored",
    } as Event).rows;
    expect(rows).toEqual([]);

    rows = project(rows, {
      type: "tool_call",
      id: "t1",
      name: "bash",
      input: {},
    } as Event).rows;
    const before = rows;
    rows = project(rows, {
      type: "tool_call",
      id: "t1",
      name: "bash",
      input: {},
    } as Event).rows;
    expect(rows).toBe(before);

    rows = project(rows, {
      type: "tool_result",
      toolCallId: "orphan",
      name: "read_file",
      content: "late",
    } as Event).rows;
    expect(skeletons(rows).at(-1)).toMatchObject({
      kind: "tool",
      tool: {
        id: "orphan",
        name: "read_file",
        input: undefined,
        status: "ok",
        result: "late",
      },
    });

    rows = project(rows, {
      type: "tool_call",
      id: "orphan",
      name: "read_file",
      input: { path: "late.ts" },
    } as Event).rows;
    expect(skeletons(rows).at(-1)).toMatchObject({
      kind: "tool",
      tool: {
        id: "orphan",
        input: { path: "late.ts" },
        status: "ok",
        result: "late",
      },
    });
  });
});

describe("transcript projection retry and transient cleanup", () => {
  function rateLimitedRows(): TestRow[] {
    let rows: TestRow[] = [];
    rows = project(rows, {
      type: "error",
      message: "HTTP 429 rate limit",
      recoverable: true,
    } as Event).rows;
    rows = project(rows, {
      type: "retry",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 100,
      reason: "rate limit",
    } as Event).rows;
    return rows;
  }

  it("drops discarded attempt rows and replaces consecutive retry banners", () => {
    let rows: TestRow[] = [];
    rows = project(rows, {
      type: "message_delta",
      messageId: "a1",
      delta: { type: "text", text: "partial" },
    } as Event).rows;
    rows = project(rows, {
      type: "tool_call",
      id: "t1",
      name: "bash",
      input: {},
    } as Event).rows;
    rows = project(rows, {
      type: "retry",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 100,
      reason: "reset",
      discardMessageId: "a1",
      discardToolCallIds: ["t1"],
    } as Event).rows;
    rows = project(rows, {
      type: "retry",
      attempt: 2,
      maxAttempts: 3,
      delayMs: 200,
      reason: "reset",
    } as Event).rows;
    expect(skeletons(rows)).toEqual([
      {
        kind: "retry",
        retry: { attempt: 2, maxAttempts: 3, delayMs: 200, reason: "reset" },
      },
    ]);
  });

  it("uses the host cleanup profile when streaming resumes", () => {
    const initial = rateLimitedRows();
    const terminalRows = project(
      initial,
      {
        type: "message_delta",
        messageId: "a1",
        delta: { type: "text", text: "resumed" },
      } as Event,
      terminal,
    ).rows;
    expect(skeletons(terminalRows).some((row) => row.kind === "retry" || row.kind === "error")).toBe(false);

    const withDurableMiddle = [
      ...initial,
      {
        skeleton: {
          kind: "usage",
          usage: { input: 1, output: 1 },
        } as TranscriptRowSkeleton,
        at: 1,
      },
      ...initial,
    ];
    const domRows = project(
      withDurableMiddle,
      {
        type: "message_delta",
        messageId: "a1",
        delta: { type: "text", text: "resumed" },
      } as Event,
      dom,
    ).rows;
    expect(skeletons(domRows).some((row) => row.kind === "retry" || row.kind === "error")).toBe(false);
    expect(skeletons(domRows).some((row) => row.kind === "usage")).toBe(true);
  });

  it("keeps transient errors as rows for terminals and as notices for DOM hosts", () => {
    const event = {
      type: "error",
      message: "HTTP 429 rate limit",
      recoverable: true,
    } as Event;
    const terminalOut = project([], event, terminal);
    expect(skeletons(terminalOut.rows)[0]?.kind).toBe("error");
    expect(terminalOut.notice).toBeUndefined();

    const domOut = project([], event, dom);
    expect(domOut.rows).toEqual([]);
    expect(domOut.notice).toEqual({ kind: "transient_error" });
    expect(domOut.error?.transient).toBe(true);
  });
});

describe("transcript projection durable rows and control-plane effects", () => {
  it("upserts active terminal plans but appends DOM plan history", () => {
    const step1 = [{ id: "p1", title: "one", status: "in_progress" as const }];
    const step2 = [{ id: "p1", title: "one", status: "completed" as const }];
    let terminalRows = project([], { type: "plan", steps: step1 } as Event, terminal).rows;
    terminalRows = project(terminalRows, { type: "plan", steps: step2 } as Event, terminal).rows;
    expect(skeletons(terminalRows).filter((row) => row.kind === "plan")).toHaveLength(1);

    let domRows = project([], { type: "plan", steps: step1 } as Event, dom).rows;
    domRows = project(domRows, { type: "plan", steps: step2 } as Event, dom).rows;
    expect(skeletons(domRows).filter((row) => row.kind === "plan")).toHaveLength(2);
  });

  it("dedupes system notices and honors host notice filtering", () => {
    const notice = {
      type: "system_notice",
      id: "n1",
      kind: "sandbox_escalation_verdict",
      text: "allowed",
    } as Event;
    let rows = project([], notice, terminal).rows;
    rows = project(rows, notice, terminal).rows;
    expect(skeletons(rows).filter((row) => row.kind === "system_notice")).toHaveLength(1);
    expect(project([], notice, dom).rows).toEqual([]);
  });

  it("carries structured media fields on system notices into the row skeleton", () => {
    const notice = {
      type: "system_notice",
      id: "n-media",
      kind: "background_job_completion",
      text: "done",
      mediaKind: "image",
      mediaPaths: ["generated-images/a-1.png", "generated-images/a-2.png"],
      mediaWidth: 640,
      mediaHeight: 480,
    } as Event;
    const rows = project([], notice, terminal).rows;
    const row = skeletons(rows).find((r) => r.kind === "system_notice");
    expect(row).toMatchObject({
      mediaKind: "image",
      mediaPaths: ["generated-images/a-1.png", "generated-images/a-2.png"],
      mediaWidth: 640,
      mediaHeight: 480,
    });
    // Absent media fields stay absent rather than materializing as undefined keys.
    const plain = project([], { type: "system_notice", id: "n-plain", kind: "k", text: "t" } as Event, terminal).rows;
    const plainRow = skeletons(plain).find((r) => r.kind === "system_notice") as Record<string, unknown>;
    expect("mediaKind" in plainRow).toBe(false);
  });

  it("updates a running goal row only for terminal policy", () => {
    const running = {
      type: "goal_progress",
      round: 1,
      maxRounds: 4,
      status: "running",
    } as Event;
    const done = {
      type: "goal_progress",
      round: 2,
      maxRounds: 4,
      status: "completed",
      reason: "done",
    } as Event;
    let rows = project([], running, terminal).rows;
    rows = project(rows, done, terminal).rows;
    expect(skeletons(rows)).toEqual([
      {
        kind: "goal",
        goal: { round: 2, maxRounds: 4, status: "completed", detail: "done" },
      },
    ]);
    expect(project([], running, dom).rows).toEqual([]);
  });

  it("returns structured effects and notices without hard-coding host copy", () => {
    const activity = project([], {
      type: "activity",
      phase: "tools",
      since: 7,
      tools: ["bash", "memory_write"],
    } as Event);
    expect(activity.effect.activity).toEqual({
      phase: "tools",
      since: 7,
      tools: ["bash"],
    });

    const failover = project([], {
      type: "provider_failover",
      from: "a",
      to: "b",
      failureKind: "rate_limit",
    } as Event);
    expect(failover.notice).toEqual({
      kind: "provider_failover",
      from: "a",
      to: "b",
      failureKind: "rate_limit",
    });

    const budget = project([], {
      type: "turn_budget",
      turn: 2,
      windDownAt: 8,
      maxTurns: 10,
      stalledTurns: 0,
    } as Event);
    expect(budget.effect.turnBudget?.turn).toBe(2);
  });
});

describe("transcript projection compaction degradation", () => {
  it("carries level, rung trace, and summary failure into the compaction row", () => {
    const rungs = [
      {
        rung: "prune" as const,
        fired: false,
        reason: "none",
        tokensBefore: 100,
        tokensAfter: 100,
      },
      {
        rung: "summarize" as const,
        fired: true,
        reason: "boom",
        tokensBefore: 100,
        tokensAfter: 100,
      },
      {
        rung: "hard-trim" as const,
        fired: true,
        reason: "trimmed",
        tokensBefore: 100,
        tokensAfter: 40,
      },
    ];
    const out = project([], {
      type: "compaction",
      summary: "cut without handoff",
      level: "hard-trim",
      rungs,
      summaryFailure: {
        cause: "error",
        detail: "boom",
        outcome: "hard-trim-fallback",
      },
    } as Event);
    expect(skeletons(out.rows)).toEqual([
      {
        kind: "compaction",
        summary: "cut without handoff",
        foldKind: undefined,
        level: "hard-trim",
        rungs,
        summaryFailure: {
          cause: "error",
          detail: "boom",
          outcome: "hard-trim-fallback",
        },
      },
    ]);
  });

  it("refreshes a repeated compaction summary instead of appending a second row", () => {
    let rows: TestRow[] = [];
    rows = project(rows, {
      type: "compaction",
      summary: "folded the earlier turns",
      level: "summarize",
      ts: 10,
    } as Event).rows;
    rows = project(rows, {
      type: "compaction",
      summary: "folded the earlier turns",
      level: "summarize",
      ts: 20,
    } as Event).rows;
    expect(skeletons(rows).filter((row) => row.kind === "compaction")).toHaveLength(1);
    expect(rows[0]?.at).toBe(10);
  });
});

describe("transcript projection token-budget reset", () => {
  it("projects the reset boundary as a visible compaction-like row", () => {
    const rungs = [
      {
        rung: "budget-reset" as const,
        fired: true,
        reason: "overflow shrink ladder exhausted",
        tokensBefore: 1000,
        tokensAfter: 30,
      },
    ];
    const out = project([], {
      type: "token_budget_reset",
      trigger: "overflow",
      reason: "overflow shrink ladder exhausted",
      message: "fresh context window",
      tokensBefore: 1000,
      tokensAfter: 30,
      level: "hard-trim",
      rungs,
    } as Event);
    expect(skeletons(out.rows)).toEqual([
      {
        kind: "compaction",
        summary: "fresh context window",
        foldKind: undefined,
        level: "hard-trim",
        rungs,
      },
    ]);
  });
});

describe("transcript projection event coverage", () => {
  it("handles every shared flat-row wire event type", () => {
    const events: Event[] = [
      { type: "activity", phase: "model", since: 1 } as Event,
      {
        type: "attempt",
        turn: 1,
        attemptIndex: 1,
        outcome: "retry",
        ts: 1,
      } as Event,
      {
        type: "bash_output",
        toolCallId: "missing",
        tail: "",
        truncated: false,
      } as Event,
      { type: "compaction", summary: "compact" } as Event,
      { type: "content_replacement", artifactRef: "a" } as Event,
      {
        type: "edit_delta",
        path: "a.ts",
        index: 0,
        total: 2,
        strategy: "exact",
        occurrences: 1,
      } as Event,
      { type: "error", message: "failed", recoverable: false } as Event,
      { type: "followup", items: [] } as Event,
      { type: "goal_progress", round: 1, status: "running" } as Event,
      { type: "goal_request", objective: "finish" } as Event,
      { type: "interrupted_run", sessionId: "s", sealedToolCalls: 0 } as Event,
      messageEvent("m", "assistant", "text"),
      {
        type: "message_delta",
        messageId: "m",
        delta: { type: "text", text: "x" },
      } as Event,
      { type: "mode", mode: "plan" } as Event,
      { type: "mode_request", mode: "plan" } as Event,
      { type: "model", model: "m" } as Event,
      {
        type: "permission_decision",
        toolCallId: "missing",
        decision: "allow",
        source: "user",
        scope: "once",
      } as Event,
      { type: "plan", steps: [] } as Event,
      {
        type: "provider_capability_degraded",
        detail: "images removed",
      } as Event,
      {
        type: "provider_failover",
        from: "a",
        to: "b",
        failureKind: "rate_limit",
      } as Event,
      {
        type: "retry",
        attempt: 1,
        maxAttempts: 2,
        delayMs: 1,
        reason: "x",
      } as Event,
      { type: "status", status: "running" } as Event,
      { type: "stop_continue", count: 1, cap: 2, reason: "verify" } as Event,
      { type: "system_notice", id: "n", kind: "k", text: "text" } as Event,
      {
        type: "team_message",
        from: "a",
        to: "b",
        content: "hello",
        timestamp: 1,
      } as Event,
      { type: "tool_call", id: "t", name: "bash", input: {} } as Event,
      {
        type: "tool_result",
        toolCallId: "t",
        name: "bash",
        content: "ok",
      } as Event,
      {
        type: "turn_budget",
        turn: 1,
        windDownAt: null,
        maxTurns: null,
        stalledTurns: 0,
      } as Event,
      { type: "usage", usage: { input: 1, output: 1 } } as Event,
      { type: "branch_summary", summary: "branch" } as Event,
    ];
    for (const event of events) {
      expect(projectTranscriptEvent([], event, terminal).handled, event.type).toBe(true);
    }
  });

  it("preserves the replay fast path by mutating the private accumulator", () => {
    const rows: TestRow[] = [];
    const out = project(rows, { type: "usage", usage: { input: 1, output: 1 } } as Event, terminal, true);
    expect(out.rows).toBe(rows);
    expect(rows).toHaveLength(1);
  });
});

describe("subagent run projection", () => {
  it("upserts runs deterministically, merges lifecycle metadata, and routes nested events", () => {
    type Run = SubagentRunSkeleton & { seen: string[]; finishedAt?: number };
    const event = (index: number, extra: Record<string, unknown> = {}) =>
      ({
        type: "subagent",
        parentToolCallId: "p",
        index,
        objective: `job ${index}`,
        ...extra,
      }) as Extract<Event, { type: "subagent" }>;
    const adapter = {
      createRun: (e: Extract<Event, { type: "subagent" }>): Run => ({
        index: e.index,
        objective: e.objective,
        state: "running",
        seen: [],
      }),
      mergeRunMetadata: (run: Run, e: Extract<Event, { type: "subagent" }>): Run =>
        e.state && e.state !== "running" ? { ...run, finishedAt: e.ts ?? 1 } : run,
      projectInnerEvent: (run: Run, inner: Event): Run => ({
        ...run,
        seen: [...run.seen, inner.type],
      }),
    };

    let runs = upsertSubagentRun<Run>([], event(2), adapter);
    runs = upsertSubagentRun(runs, event(0, { sessionId: "sub_0", runSeq: 7, background: true }), adapter);
    expect(runs.map((run) => run.index)).toEqual([0, 2]);
    expect(runs[0]).toMatchObject({
      sessionId: "sub_0",
      runSeq: 7,
      background: true,
      state: "running",
    });

    runs = upsertSubagentRun(
      runs,
      event(0, {
        state: "ok",
        ts: 42,
        event: { type: "status", status: "idle" } as Event,
      }),
      adapter,
    );
    expect(runs[0]).toMatchObject({
      state: "ok",
      finishedAt: 42,
      seen: ["status"],
    });
    expect(runs).toHaveLength(2);
  });
});
