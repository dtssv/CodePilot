// Transcript reducer: events in, rows out.

import type { Event } from "@codepilot/core";
import { describe, expect, it } from "vitest";
import { getLocale, setLocale } from "../src/i18n.js";
import { type Action, type AppState, addUsage, initialState, reducer } from "../src/state/reducer.js";
import type { Row } from "../src/state/rows.js";

function drive(events: Event[], from = initialState("/repo")): AppState {
  return events.reduce((acc, event) => reducer(acc, { type: "event", event }), from);
}

function apply(state: AppState, ...actions: Action[]): AppState {
  return actions.reduce((acc, a) => reducer(acc, a), state);
}

const messages = (state: AppState): Extract<Row, { kind: "message" }>[] =>
  state.rows.filter((r): r is Extract<Row, { kind: "message" }> => r.kind === "message");
const tools = (state: AppState): Extract<Row, { kind: "tool" }>[] => state.rows.filter((r): r is Extract<Row, { kind: "tool" }> => r.kind === "tool");

describe("streaming messages", () => {
  it("accumulates deltas into one row and finalises on the message event", () => {
    let state = drive([
      {
        type: "message_delta",
        messageId: "m1",
        delta: { type: "text", text: "Hel" },
      },
      {
        type: "message_delta",
        messageId: "m1",
        delta: { type: "text", text: "lo" },
      },
    ]);
    expect(messages(state)).toHaveLength(1);
    expect(messages(state)[0]?.msg).toMatchObject({
      text: "Hello",
      streaming: true,
    });
    expect(state.status).toBe("thinking");

    state = reducer(state, {
      type: "event",
      event: {
        type: "message",
        id: "m1",
        role: "assistant",
        content: [{ type: "text", text: "Hello" }],
        model: "claude-sonnet-4-5",
      },
    });
    expect(messages(state)).toHaveLength(1);
    expect(messages(state)[0]?.msg).toMatchObject({
      text: "Hello",
      streaming: false,
      model: "claude-sonnet-4-5",
    });
    expect(state.model).toBe("claude-sonnet-4-5");
  });

  it("shows non-sensitive sealed and nested tool names in interrupted recovery notice", () => {
    const state = drive([
      {
        type: "interrupted_run",
        sessionId: "s1",
        sealedToolCalls: 1,
        sealedTools: [
          {
            toolCallId: "outer",
            name: "code_mode",
            error: {
              code: "outcome_unknown",
              retryable: false,
              origin: "runtime",
            },
          },
        ],
        sealedNestedInvocations: [
          {
            invocationId: "nested_1",
            parentToolCallId: "outer",
            name: "write_file",
            error: {
              code: "outcome_unknown",
              retryable: false,
              origin: "runtime",
            },
          },
        ],
      },
    ]);
    expect(state.notice).toContain("sealed 1 interrupted tool call: code_mode, write_file");
  });

  it("applies model switch events with providerId without a toast", () => {
    const state = drive([{ type: "model", model: "qwen-plus", providerId: "tongyi" }]);
    expect(state.model).toBe("qwen-plus");
    expect(state.providerId).toBe("tongyi");
    expect(state.notice).toBeUndefined();
  });

  it("projects tool-input JSON deltas into a pre-seal streaming row", () => {
    const pad = "x".repeat(100);
    const state = drive([
      {
        type: "message_delta",
        messageId: "m1",
        delta: {
          type: "tool_input_json",
          toolCallId: "t1",
          partialJson: `{"path":"src/f.ts","content":"${pad}`,
          toolName: "write_file",
        },
      },
    ]);
    expect(tools(state)).toHaveLength(1);
    const tool = tools(state)[0]!.tool;
    expect(tool.status).toBe("streaming");
    expect(tool.name).toBe("write_file");
    expect(tool.inputStream?.path).toBe("src/f.ts");
    expect(tool.inputStream?.content?.chars).toBe(100);
  });

  it("the seal retires the streaming preview and exposes authoritative input", () => {
    const state = drive([
      {
        type: "message_delta",
        messageId: "m1",
        delta: {
          type: "tool_input_json",
          toolCallId: "t1",
          partialJson: '{"path":"f',
          toolName: "write_file",
        },
      },
      {
        type: "tool_call",
        id: "t1",
        name: "write_file",
        input: { path: "f.ts" },
      } as Event,
    ]);
    const tool = tools(state)[0]!.tool;
    expect(tool.status).toBe("running");
    expect(tool.input).toEqual({ path: "f.ts" });
    expect(tool.inputStream).toBeUndefined();
  });

  it("accumulates reasoning deltas into the message row and keeps text separate", () => {
    let state = drive([
      {
        type: "message_delta",
        messageId: "m1",
        delta: { type: "reasoning", text: "Let me " },
      },
      {
        type: "message_delta",
        messageId: "m1",
        delta: { type: "reasoning", text: "think." },
      },
      {
        type: "message_delta",
        messageId: "m1",
        delta: { type: "text", text: "Answer" },
      },
    ]);
    expect(messages(state)).toHaveLength(1);
    expect(messages(state)[0]?.msg).toMatchObject({
      reasoning: "Let me think.",
      text: "Answer",
      streaming: true,
    });

    // Reasoning survives the terminal message event (which only carries the answer).
    state = reducer(state, {
      type: "event",
      event: {
        type: "message",
        id: "m1",
        role: "assistant",
        content: [{ type: "text", text: "Answer" }],
      },
    });
    expect(messages(state)[0]?.msg).toMatchObject({
      reasoning: "Let me think.",
      text: "Answer",
      streaming: false,
    });
  });

  it("starts a message row from a reasoning delta when thinking precedes any text", () => {
    const state = drive([
      {
        type: "message_delta",
        messageId: "m1",
        delta: { type: "reasoning", text: "Hmm" },
      },
    ]);
    expect(messages(state)).toHaveLength(1);
    expect(messages(state)[0]?.msg).toMatchObject({
      reasoning: "Hmm",
      text: "",
      streaming: true,
    });
    expect(state.status).toBe("thinking");
  });

  it("keeps accumulated text when the final message carries none", () => {
    // A tool-only assistant turn has no text blocks; replacing with "" would
    // erase what the user already read.
    let state = drive([
      {
        type: "message_delta",
        messageId: "m1",
        delta: { type: "text", text: "partial" },
      },
    ]);
    state = reducer(state, {
      type: "event",
      event: { type: "message", id: "m1", role: "assistant", content: [] },
    });
    expect(messages(state)[0]?.msg.text).toBe("partial");
  });

  it("shows the user's prompt once, from the server's echo", () => {
    // `agent.ts` appends the user message to the transcript, so the UI must
    // not also add its own optimistic copy.
    const state = apply(
      initialState("/repo"),
      { type: "sending" },
      {
        type: "event",
        event: {
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "do the thing" }],
        },
      },
    );
    const userRows = messages(state).filter((r) => r.msg.role === "user");
    expect(userRows).toHaveLength(1);
    expect(userRows[0]?.msg.text).toBe("do the thing");
  });
});

describe("tool calls", () => {
  it("pairs a result onto its call and derives a diff for edits", () => {
    let state = drive([
      {
        type: "tool_call",
        id: "t1",
        name: "edit_file",
        input: { path: "a.ts", search: "x", replace: "y" },
      },
    ]);
    expect(tools(state)[0]?.tool.status).toBe("running");
    expect(tools(state)[0]?.tool.change?.path).toBe("a.ts");

    state = reducer(state, {
      type: "event",
      event: {
        type: "tool_result",
        toolCallId: "t1",
        name: "edit_file",
        content: "replaced 1 occurrence",
      },
    });
    expect(tools(state)).toHaveLength(1);
    expect(tools(state)[0]?.tool).toMatchObject({
      status: "ok",
      result: "replaced 1 occurrence",
    });
  });

  it("marks an errored result and keeps the artifact ref", () => {
    const state = drive([
      {
        type: "tool_call",
        id: "t1",
        name: "bash",
        input: { command: "false" },
      },
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "bash",
        content: "exit 1",
        isError: true,
        artifactRef: "artifact://1",
      },
    ]);
    expect(tools(state)[0]?.tool).toMatchObject({
      status: "error",
      artifactRef: "artifact://1",
    });
    // Non-mutating tools get no diff view.
    expect(tools(state)[0]?.tool.change).toBeNull();
  });

  it("shows an orphan result rather than dropping it", () => {
    // Resuming mid-turn can deliver a result whose call is not in view.
    const state = drive([
      {
        type: "tool_result",
        toolCallId: "gone",
        name: "grep",
        content: "3 matches",
      },
    ]);
    expect(tools(state)[0]?.tool).toMatchObject({
      id: "gone",
      name: "grep",
      status: "ok",
      result: "3 matches",
    });
  });
});

describe("side channels", () => {
  it("records request timing without a row and keeps the reducer total", () => {
    // Regression: a `request` event must record timing and leave rows
    // untouched, so a following event still applies.
    const state = drive([
      {
        type: "request",
        startedAt: 1000,
        finishedAt: 4000,
        durationMs: 3000,
        ttftMs: 800,
        model: "m",
        inputTokens: 1200,
        outputTokens: 40,
        ok: true,
      },
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      },
    ]);
    expect(state.lastRequest).toMatchObject({
      durationMs: 3000,
      ttftMs: 800,
      inputTokens: 1200,
      outputTokens: 40,
    });
    // The request event added no row; only the message did.
    expect(state.rows.map((r) => r.kind)).toEqual(["message"]);
    expect(messages(state)[0]?.msg.text).toBe("done");
  });

  it("renders a durable system_notice as a transcript row exactly once", () => {
    const event: Event = {
      type: "system_notice",
      id: "notice_1",
      kind: "background_subagent_completion",
      text: "[background sub-agent sub_1 finished] objective: inspect\n\nresult body",
      ts: 1234,
    };
    const state = drive([event, event]);
    const rows = state.rows.filter((r): r is Extract<Row, { kind: "system_notice" }> => r.kind === "system_notice");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "notice_1",
      noticeKind: "background_subagent_completion",
      at: 1234,
    });
    expect(rows[0]?.text).toContain("result body");
    expect(messages(state)).toHaveLength(0);
    // Control-plane system notices live in the transcript; they are not
    // transient toasts over the composer.
    expect(state.notice).toBeUndefined();
  });

  it("tracks plan, usage, compaction and mode rows", () => {
    const state = drive([
      {
        type: "plan",
        steps: [{ id: "s1", title: "do it", status: "in_progress" }],
      },
      { type: "usage", usage: { input: 10, output: 5, costUSD: 0.01 } },
      { type: "usage", usage: { input: 2, output: 1, costUSD: 0.002 } },
      { type: "compaction", summary: "folded 30 events" },
      { type: "mode", mode: "plan" },
    ]);
    expect(state.plan[0]?.title).toBe("do it");
    expect(state.usage).toMatchObject({ input: 12, output: 6 });
    expect(state.usage.costUSD).toBeCloseTo(0.012);
    expect(state.agentMode).toBe("plan");
    expect(state.notice).toBe("mode → plan");
    expect(state.rows.map((r) => r.kind)).toEqual(["plan", "usage", "usage", "compaction", "mode"]);
  });

  it("keeps one compaction row when the same summary is delivered twice", () => {
    const state = drive([
      {
        type: "compaction",
        summary: "folded the earlier turns",
        level: "summarize",
      },
      {
        type: "compaction",
        summary: "folded the earlier turns",
        level: "summarize",
      },
    ]);
    expect(state.rows.filter((r) => r.kind === "compaction")).toHaveLength(1);
  });

  it("renders team_message events as team rows with the event's timestamp", () => {
    const state = drive([
      {
        type: "team_message",
        from: "lead",
        to: "worker-1",
        content: "update the callers",
        timestamp: 1700,
        kind: "assignment",
      },
    ]);
    const row = state.rows[0] as Extract<Row, { kind: "team" }>;
    expect(row.at).toBe(1700);
    expect(row.team).toMatchObject({
      from: "lead",
      to: "worker-1",
      kind: "assignment",
    });
  });

  it("defaults a team message with no kind", () => {
    const state = drive([
      {
        type: "team_message",
        from: "team",
        to: "all",
        content: "hi",
        timestamp: 1,
      },
    ]);
    expect((state.rows[0] as Extract<Row, { kind: "team" }>).team.kind).toBe("msg");
  });

  it("ignores mode_request for UI (mode event carries the toast)", () => {
    const state = drive([
      {
        type: "mode_request",
        mode: "agent",
        reason: "plan approved via plan tool",
      },
    ]);
    expect(state.rows).toHaveLength(0);
    expect(state.notice).toBeUndefined();
  });

  it("records a turn_budget snapshot without a row and clears it on idle", () => {
    let state = drive([
      {
        type: "turn_budget",
        turn: 2,
        windDownAt: 4,
        maxTurns: 4,
        stalledTurns: 1,
        warning: true,
      },
    ]);
    expect(state.rows).toHaveLength(0);
    expect(state.turnBudget).toEqual({
      turn: 2,
      windDownAt: 4,
      maxTurns: 4,
      stalledTurns: 1,
      warning: true,
    });
    // Settling the prompt clears the snapshot.
    state = reducer(state, {
      type: "event",
      event: { type: "status", status: "idle" },
    });
    expect(state.turnBudget).toBeUndefined();
  });

  it("surfaces a provider_failover as a transient notice without a row", () => {
    const state = drive([
      {
        type: "provider_failover",
        from: "openai",
        to: "anthropic",
        reason: "429",
        failureKind: "rate_limit",
      },
    ]);
    expect(state.rows).toHaveLength(0);
    expect(state.notice).toMatch(/openai → anthropic/);
    expect(state.notice).toMatch(/rate_limit/);
  });
});

describe("status transitions", () => {
  it("returns to idle on a fatal error but not a recoverable one", () => {
    let state = drive([{ type: "status", status: "running" }]);
    expect(state.status).toBe("thinking");
    // Recoverable rate-limit noise is toast-only (no sticky error row).
    state = reducer(state, {
      type: "event",
      event: {
        type: "error",
        message: "rate limited, retrying",
        recoverable: true,
      },
    });
    expect(state.status).toBe("thinking");
    expect(state.rows.some((r) => r.kind === "error")).toBe(false);
    state = reducer(state, {
      type: "event",
      event: { type: "error", message: "tool failed: boom", recoverable: true },
    });
    expect(state.status).toBe("thinking");
    expect(state.rows.some((r) => r.kind === "error")).toBe(true);
    state = reducer(state, {
      type: "event",
      event: { type: "error", message: "no api key", recoverable: false },
    });
    expect(state.status).toBe("idle");
  });

  it("does not let a running status close an open dialog", () => {
    // The permission dialog must survive the status events that keep arriving
    // while the agent waits for the answer.
    let state = apply(initialState(), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
    });
    state = apply(state, {
      type: "permission",
      req: {
        requestId: "r1",
        sessionId: "s1",
        toolName: "bash",
        input: { command: "rm -rf build" },
        reason: "destructive",
      },
    });
    expect(state.status).toBe("waiting_permission");
    state = reducer(state, {
      type: "event",
      event: { type: "status", status: "running" },
    });
    expect(state.status).toBe("waiting_permission");
    state = apply(state, { type: "permission-resolved" });
    expect(state.permission).toBeUndefined();
    expect(state.status).toBe("thinking");
  });

  it("maps compacting through", () => {
    const state = drive([{ type: "status", status: "compacting" }]);
    expect(state.status).toBe("compacting");
  });
});

describe("connection and sessions", () => {
  it("keeps the transcript when the socket drops", () => {
    // A dropped connection is recoverable; erasing what the user was reading
    // would be worse than showing a stale transcript.
    let state = drive([
      {
        type: "message",
        id: "m1",
        role: "assistant",
        content: [{ type: "text", text: "kept" }],
      },
    ]);
    state = apply(state, { type: "disconnected", error: "closed" });
    expect(state.rows).toHaveLength(1);
    expect(state.connection).toBe("disconnected");
    expect(state.connectionError).toBe("closed");
    expect(state.status).toBe("idle");
  });

  it("replays a resumed session's history through the same code path", () => {
    const history: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "hi" }],
      },
      {
        type: "tool_call",
        id: "t1",
        name: "read_file",
        input: { path: "a.ts" },
      },
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "read_file",
        content: "contents",
      },
      { type: "usage", usage: { input: 5, output: 2 } },
    ];
    const state = apply(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s9",
      agentMode: "agent",
      history,
    });
    expect(state.sessionId).toBe("s9");
    expect(messages(state)).toHaveLength(1);
    expect(tools(state)[0]?.tool.status).toBe("ok");
    expect(state.usage).toMatchObject({ input: 5, output: 2 });
  });

  it("does not toast historical system notices when replaying a resumed session", () => {
    const history: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "hi" }],
      },
      {
        type: "system_notice",
        id: "n1",
        kind: "cache_miss_attributed",
        text: "prompt cache miss attributed: prefix — detail",
      },
      { type: "mode", mode: "plan" },
    ];
    const live = drive(history);
    expect(live.notice).toBe("mode → plan");

    const replayed = apply(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s9",
      agentMode: "agent",
      history,
    });
    expect(replayed.rows.some((r) => r.kind === "system_notice")).toBe(true);
    expect(replayed.notice).toBeUndefined();
  });

  it("mutes noisy control-plane toasts and localizes live projection notices", () => {
    const background = drive([
      {
        type: "system_notice",
        id: "n1",
        kind: "background_job_completion",
        text: "job done",
      },
    ]);
    expect(background.notice).toBeUndefined();

    const editProgress = drive([
      {
        type: "edit_delta",
        path: "src/a.ts",
        index: 0,
        total: 2,
        strategy: "exact",
        occurrences: 1,
      } as Event,
    ]);
    expect(editProgress.notice).toBeUndefined();

    const prev = getLocale();
    try {
      setLocale("zh");
      const mode = drive([{ type: "mode", mode: "plan" }]);
      expect(mode.notice).toBe("模式 → plan");
      const goal = drive([{ type: "goal_progress", round: 2, maxRounds: 4, status: "completed", reason: "done" }]);
      expect(goal.notice).toBe("目标 · 第 2/4 轮 · 已完成 — done");
    } finally {
      setLocale(prev);
    }
  });

  it("batched replay yields the same rows as driving events one-by-one (O(N) fold stays equivalent)", () => {
    // The resume fast path must produce byte-identical rows to the live path.
    // Stamp every event with an explicit `ts` so both folds derive row
    // timestamps from it rather than Date.now().
    const ts = 1_700_000_000_000;
    const history: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "do it" }],
        ts,
      },
      {
        type: "message_delta",
        messageId: "a1",
        delta: { type: "text", text: "wor" },
        ts,
      },
      {
        type: "message_delta",
        messageId: "a1",
        delta: { type: "text", text: "king" },
        ts,
      },
      {
        type: "tool_call",
        id: "t1",
        name: "read_file",
        input: { path: "a.ts" },
        ts,
      },
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "read_file",
        content: "contents",
        ts,
      },
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "working" }],
        ts,
      },
      {
        type: "plan",
        steps: [{ id: "s1", title: "step", status: "completed" }],
        ts,
      },
      { type: "usage", usage: { input: 10, output: 4 }, ts },
    ];

    // Live path: each event through the reducer onto a fresh session.
    const live = history.reduce(
      (acc, event) => reducer(acc, { type: "event", event }),
      apply(initialState("/repo"), {
        type: "session-opened",
        sessionId: "s1",
        agentMode: "agent",
        history: [],
      }),
    );

    // Replay path: all history folded in one session-opened.
    const replayed = apply(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history,
    });

    expect(replayed.rows).toEqual(live.rows);
    expect(replayed.plan).toEqual(live.plan);
    expect(replayed.usage).toEqual(live.usage);
  });

  it("replay strips transient retry/429 banners once at the end of the fold", () => {
    const history: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "go" }],
      },
      // A recoverable rate-limit error mid-turn (transient banner)…
      { type: "error", message: "HTTP 429 rate limit", recoverable: true },
      // …then the turn resumes and completes.
      {
        type: "message_delta",
        messageId: "a1",
        delta: { type: "text", text: "done" },
      },
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "done" }],
      },
    ];
    const state = apply(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history,
    });
    // The transient 429 banner must not linger after the resumed turn.
    expect(state.rows.some((r) => r.kind === "error")).toBe(false);
    expect(messages(state)).toHaveLength(2);
  });

  it("clears prior state when a new session opens", () => {
    let state = drive([{ type: "plan", steps: [{ id: "s", title: "old", status: "pending" }] }]);
    state = apply(state, {
      type: "session-opened",
      sessionId: "fresh",
      agentMode: "chat",
    });
    expect(state.rows).toHaveLength(0);
    expect(state.plan).toHaveLength(0);
    expect(state.usage).toEqual({ input: 0, output: 0 });
    expect(state.agentMode).toBe("chat");
  });
});

describe("addUsage", () => {
  it("sums present fields and leaves absent ones absent", () => {
    expect(addUsage({ input: 1, output: 2 }, { input: 3, output: 4 })).toEqual({
      input: 4,
      output: 6,
      cacheRead: undefined,
      cacheWrite: undefined,
      costUSD: undefined,
    });
    expect(addUsage({ input: 0, output: 0, cacheRead: 5 }, { input: 0, output: 0 }).cacheRead).toBe(5);
  });
});

describe("prompts are scoped to their session", () => {
  const perm = (sessionId: string, requestId: string) => ({
    requestId,
    sessionId,
    toolName: "bash",
    input: {},
    reason: "",
  });
  const open = (s: ReturnType<typeof initialState>, sessionId: string) =>
    reducer(s, {
      type: "session-opened",
      sessionId,
      agentMode: "agent",
      history: [],
    } as never);

  it("parks another session's prompt and restores it on switch back", () => {
    let s = open(initialState("/w"), "s2");
    s = reducer(s, { type: "permission", req: perm("s1", "s1#1") });
    expect(s.permission).toBeUndefined();
    expect(s.status).toBe("idle");

    s = reducer(s, { type: "permission", req: perm("s2", "s2#1") });
    expect(s.permission?.requestId).toBe("s2#1");

    s = open(s, "s1");
    expect(s.permission?.requestId).toBe("s1#1");
    expect(s.status).toBe("waiting_permission");

    s = open(s, "s2");
    expect(s.permission?.requestId).toBe("s2#1");
  });

  it("queues parallel permission requests instead of overwriting them", () => {
    let s = open(initialState("/w"), "s1");
    for (const id of ["s1#1", "s1#2", "s1#3"]) s = reducer(s, { type: "permission", req: perm("s1", id) });
    expect(s.permissions?.map((p) => p.requestId)).toEqual(["s1#1", "s1#2", "s1#3"]);
    const seen: string[] = [];
    while (s.permission) {
      seen.push(s.permission.requestId);
      s = reducer(s, { type: "permission-resolved" });
    }
    expect(seen).toEqual(["s1#1", "s1#2", "s1#3"]);
    expect(s.status).toBe("thinking");
  });

  it("drops a parked prompt once another client answers it", () => {
    let s = open(initialState("/w"), "s2");
    s = reducer(s, { type: "permission", req: perm("s1", "s1#1") });
    s = reducer(s, { type: "permission-resolved", requestId: "s1#1" });
    s = open(s, "s1");
    expect(s.permission).toBeUndefined();
  });

  it("session-closed clears the transcript and does not surface parked prompts", () => {
    let s = open(initialState("/w"), "s1");
    s = reducer(s, {
      type: "event",
      event: {
        type: "message",
        id: "m1",
        role: "assistant",
        content: [{ type: "text", text: "still running" }],
      },
    });
    s = reducer(s, { type: "permission", req: perm("s1", "s1#1") });
    // Park another session's prompt, then leave s1 (e.g. open a new workspace).
    s = reducer(s, { type: "permission", req: perm("s2", "s2#1") });
    s = reducer(s, { type: "session-closed" });
    expect(s.sessionId).toBeUndefined();
    expect(s.rows).toHaveLength(0);
    expect(s.activity).toBeUndefined();
    expect(s.permission).toBeUndefined();
    expect(s.question).toBeUndefined();
    expect(s.status).toBe("idle");
    // s1's prompt is dropped; s2's stays parked but must not show with no session.
    expect(s.pending?.permissions.map((p) => p.requestId)).toEqual(["s2#1"]);
  });
});

describe("sub-agent progress", () => {
  it("reduces each sub-agent's events into its own view", () => {
    const sub = (index: number, extra: Record<string, unknown>) =>
      ({
        type: "subagent",
        parentToolCallId: "call_1",
        index,
        objective: `job ${index}`,
        ...extra,
      }) as Event;
    let s = initialState("/w");
    for (const e of [
      sub(0, { state: "running" }),
      sub(1, { state: "running" }),
      sub(0, {
        event: {
          type: "tool_call",
          id: "a",
          name: "read_file",
          input: { path: "x.ts" },
        },
      }),
      sub(0, {
        event: {
          type: "tool_result",
          toolCallId: "a",
          name: "read_file",
          content: "ok",
        },
      }),
      sub(0, { state: "ok" }),
    ]) {
      s = reducer(s, { type: "event", event: e });
    }
    const runs = s.subagents?.call_1 ?? [];
    expect(runs.map((r) => [r.index, r.state])).toEqual([
      [0, "ok"],
      [1, "running"],
    ]);
    expect(runs[0]!.view.rows.filter((r) => r.kind === "tool")).toHaveLength(1);
    // The parent transcript is untouched.
    expect(s.rows).toHaveLength(0);
  });
});

describe("follow-up queue events", () => {
  it("stores followUps from followup events", () => {
    let s = initialState("/repo");
    s = drive(
      [
        {
          type: "followup",
          action: "queued",
          items: [
            { id: "fu_1", text: "next", queuedAt: 1 },
            { id: "fu_2", text: "after", queuedAt: 2 },
          ],
        },
      ],
      s,
    );
    expect(s.followUps?.map((f) => f.text)).toEqual(["next", "after"]);
    s = drive(
      [
        {
          type: "followup",
          action: "removed",
          items: [{ id: "fu_2", text: "after", queuedAt: 2 }],
        },
      ],
      s,
    );
    expect(s.followUps?.map((f) => f.id)).toEqual(["fu_2"]);
    s = drive(
      [
        {
          type: "followup",
          action: "updated",
          items: [{ id: "fu_2", text: "after (edited)", queuedAt: 2 }],
        },
      ],
      s,
    );
    expect(s.followUps?.map((f) => f.text)).toEqual(["after (edited)"]);
  });

  it("clears queued follow-ups when switching into another session (no cross-session leak)", () => {
    // Session A queues a follow-up.
    let s = initialState("/repo");
    s = reducer(s, {
      type: "session-opened",
      sessionId: "A",
      agentMode: "agent",
    });
    s = drive(
      [
        {
          type: "followup",
          action: "queued",
          items: [{ id: "fu_a", text: "A's queued message", queuedAt: 1 }],
        },
      ],
      s,
    );
    expect(s.followUps?.map((f) => f.text)).toEqual(["A's queued message"]);

    // Switch to session B: A's queued follow-up must NOT survive into B.
    s = reducer(s, {
      type: "session-opened",
      sessionId: "B",
      agentMode: "agent",
    });
    expect(s.sessionId).toBe("B");
    expect(s.followUps).toBeUndefined();
    expect(s.lastRequest).toBeUndefined();
  });

  it("drops a queued follow-up once its user message is on screen", () => {
    let s = initialState("/repo");
    s = drive(
      [
        {
          type: "followup",
          action: "queued",
          items: [
            { id: "fu_sent", text: "already sent", queuedAt: 1 },
            { id: "fu_wait", text: "still waiting", queuedAt: 2 },
          ],
        },
      ],
      s,
    );
    s = drive(
      [
        {
          type: "message",
          id: "u_sent",
          role: "user",
          content: [{ type: "text", text: "already sent" }],
          inboxItemId: "fu_sent",
        },
      ],
      s,
    );
    expect(s.followUps?.map((f) => f.id)).toEqual(["fu_wait"]);

    // A late queue snapshot must not resurrect the message that already ran.
    s = drive(
      [
        {
          type: "followup",
          action: "queued",
          items: [
            { id: "fu_sent", text: "already sent", queuedAt: 1 },
            { id: "fu_wait", text: "still waiting", queuedAt: 2 },
          ],
        },
      ],
      s,
    );
    expect(s.followUps?.map((f) => f.id)).toEqual(["fu_wait"]);
  });

  it("moves a late steer from pending injections to the follow-up queue", () => {
    let s = reducer(initialState("/repo"), { type: "pending-steer", text: "stop and summarize" });
    s = reducer(s, { type: "pending-steer", text: "second correction" });
    expect(s.pendingSteers).toEqual(["stop and summarize", "second correction"]);

    // The turn ended before consuming the first steer: the core converted it
    // into a prepared follow-up and emitted the updated queue snapshot.
    s = drive(
      [
        {
          type: "followup",
          action: "queued",
          items: [{ id: "st_1", text: "stop and summarize", queuedAt: 1 }],
        },
      ],
      s,
    );
    // The converted item now lives in followUps (not the "after current step"
    // banner), while any still-pending steer stays visible until its own turn.
    expect(s.followUps?.map((f) => f.id)).toEqual(["st_1"]);
    expect(s.pendingSteers).toEqual(["second correction"]);
  });

  it("clears a converted steer when its user message lacks the steer flag", () => {
    let s = reducer(initialState("/repo"), { type: "pending-steer", text: "correction" });
    s = drive(
      [
        {
          type: "message",
          id: "u_late",
          role: "user",
          content: [{ type: "text", text: "correction" }],
          inboxItemId: "st_late",
        },
      ],
      s,
    );
    expect(s.pendingSteers).toBeUndefined();
  });

  it("clears pending injections when the run settles idle", () => {
    let s = reducer(initialState("/repo"), { type: "pending-steer", text: "correction" });
    s = drive([{ type: "status", status: "idle" }], s);
    expect(s.pendingSteers).toBeUndefined();
  });

  it("history-prepend joins a tool_call split from its tool_result", () => {
    let s = reducer(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history: [
        {
          type: "tool_result",
          toolCallId: "w1",
          name: "write_file",
          content: "wrote /repo/a.ts (4 bytes, 1 lines)",
        },
      ],
      historyBefore: 1,
    });
    expect(tools(s)).toHaveLength(1);
    expect(tools(s)[0]!.tool.input).toBeUndefined();

    s = reducer(s, {
      type: "history-prepend",
      events: [
        {
          type: "tool_call",
          id: "w1",
          name: "write_file",
          input: { path: "/repo/a.ts", content: "hi\n" },
        },
      ],
      historyTruncated: false,
    });
    const rows = tools(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tool.input).toEqual({
      path: "/repo/a.ts",
      content: "hi\n",
    });
    expect(rows[0]!.tool.status).toBe("ok");
    expect(rows[0]!.tool.result).toContain("wrote /repo/a.ts");
    expect(rows[0]!.tool.change?.path).toBe("/repo/a.ts");
  });

  it("session-opened paints a history tail; history-prepend inserts older rows ahead", () => {
    let s = reducer(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history: [
        {
          type: "message",
          id: "u2",
          role: "user",
          content: [{ type: "text", text: "later" }],
        },
        {
          type: "message",
          id: "a2",
          role: "assistant",
          content: [{ type: "text", text: "reply later" }],
        },
        { type: "usage", usage: { input: 100, output: 10, cacheRead: 50 } },
      ],
      historyBefore: 2,
    });
    expect(s.historyBefore).toBe(2);
    expect(messages(s).map((m) => m.msg.text)).toEqual(["later", "reply later"]);
    expect(s.usage).toEqual({ input: 100, output: 10, cacheRead: 50 });

    s = reducer(s, {
      type: "history-prepend",
      events: [
        {
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "earlier" }],
        },
        {
          type: "message",
          id: "a1",
          role: "assistant",
          content: [{ type: "text", text: "reply earlier" }],
        },
        { type: "usage", usage: { input: 200, output: 20, cacheRead: 80 } },
      ],
      historyTruncated: false,
    });
    expect(s.historyBefore).toBeUndefined();
    expect(messages(s).map((m) => m.msg.text)).toEqual(["earlier", "reply earlier", "later", "reply later"]);
    // Prefix usage must merge into the resume-tail totals (not stay on the tail alone).
    expect(s.usage).toEqual({ input: 300, output: 30, cacheRead: 130 });
  });

  it("history-prepend is ignored when it belongs to a session the user already left", () => {
    const s = reducer(initialState("/w"), {
      type: "session-opened",
      sessionId: "s2",
      agentMode: "agent",
      history: [{ type: "message", id: "u2", role: "user", content: [{ type: "text", text: "new" }] }],
    });
    const stale = reducer(s, {
      type: "history-prepend",
      sessionId: "s1",
      events: [{ type: "message", id: "old", role: "user", content: [{ type: "text", text: "old page" }] }],
      historyTruncated: false,
    });
    expect(stale).toBe(s);
    expect(stale.rows).toHaveLength(1);
  });

  it("history-prepend restores a plan that lived only on the older page", () => {
    let s = reducer(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history: [
        {
          type: "message",
          id: "u2",
          role: "user",
          content: [{ type: "text", text: "later" }],
        },
      ],
      historyBefore: 1,
    });
    expect(s.plan).toEqual([]);

    s = reducer(s, {
      type: "history-prepend",
      events: [
        {
          type: "plan",
          steps: [{ id: "s1", title: "do it", status: "in_progress" }],
        },
        {
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "earlier" }],
        },
      ],
      historyTruncated: false,
    });
    expect(s.plan).toEqual([{ id: "s1", title: "do it", status: "in_progress" }]);
    expect(s.rows.some((r) => r.kind === "plan")).toBe(true);
  });

  it("session-opened with a server usageTotal settles the footer immediately", () => {
    let s = reducer(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history: [
        {
          type: "message",
          id: "u2",
          role: "user",
          content: [{ type: "text", text: "later" }],
        },
        { type: "usage", usage: { input: 100, output: 10, cacheRead: 50 } },
      ],
      historyBefore: 2,
      // The server scanned the whole stream: 900 input tokens live in the
      // not-yet-loaded prefix. The footer must show the final total from the
      // first paint, not the tail-only 100.
      usageTotal: { input: 1000, output: 40, cacheRead: 500 },
    });
    expect(s.usage).toEqual({ input: 1000, output: 40, cacheRead: 500 });

    // Scrolling up must not move the number: the prefix usage is already
    // inside the authoritative total.
    s = reducer(s, {
      type: "history-prepend",
      events: [
        {
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "earlier" }],
        },
        { type: "usage", usage: { input: 900, output: 30, cacheRead: 450 } },
      ],
      historyTruncated: false,
    });
    expect(s.usage).toEqual({ input: 1000, output: 40, cacheRead: 500 });
    // Live post-open usage still accumulates on top of the total.
    s = reducer(s, {
      type: "event",
      event: { type: "usage", usage: { input: 7, output: 3 } } as never,
    });
    expect(s.usage.input).toBe(1007);
    expect(s.usage.output).toBe(43);
  });

  it("folds a workspace snapshot into the changed-files ledger", () => {
    let s = reducer(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history: [],
      filesTouched: [],
    });
    s = reducer(s, {
      type: "event",
      event: {
        type: "workspace_files",
        files: [
          {
            path: "notes/from-script.md",
            status: "added",
            added: 3,
            removed: 0,
          },
        ],
      },
    });
    expect(s.touchedFiles?.map((f) => f.path)).toEqual(["notes/from-script.md"]);
  });

  it("session-opened with a server filesTouched ledger survives a truncated replay tail", () => {
    const s = reducer(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history: [
        {
          type: "message",
          id: "u2",
          role: "user",
          content: [{ type: "text", text: "later" }],
        },
      ],
      historyBefore: 4,
      filesTouched: [
        {
          path: "old.md",
          kind: "written",
          edits: 1,
          added: 2,
          removed: 0,
          lastAt: 1,
        },
      ],
    });
    expect(s.filesAuthoritative).toBe(true);
    expect(s.touchedFiles?.map((f) => f.path)).toEqual(["old.md"]);
  });

  it("a fresh session-opened does not inherit usageAuthoritative from the previous session", () => {
    let s = reducer(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history: [],
      usageTotal: { input: 500, output: 20 },
    });
    expect(s.usageAuthoritative).toBe(true);
    // Switching to a session served by an older server (no total) must fall
    // back to accumulation — the flag must not leak across sessions.
    s = reducer(s, {
      type: "session-opened",
      sessionId: "s2",
      agentMode: "agent",
      history: [{ type: "usage", usage: { input: 11, output: 4 } }],
    });
    expect(s.usageAuthoritative).toBeUndefined();
    s = reducer(s, {
      type: "history-prepend",
      events: [{ type: "usage", usage: { input: 89, output: 16 } }],
      historyTruncated: false,
    });
    expect(s.usage).toMatchObject({ input: 100, output: 20 });
  });
});

describe("permission_decision annotation", () => {
  const permEvent = (over: Record<string, unknown> = {}): Extract<Event, { type: "permission_decision" }> =>
    ({
      type: "permission_decision",
      invocationId: "inv1",
      toolCallId: "t1",
      tool: "bash",
      decision: "allow",
      source: "rule",
      scope: "session",
      reason: "user always (session) grant",
      policyVersion: 3,
      ...over,
    }) as Extract<Event, { type: "permission_decision" }>;

  it("attaches the adjudication to the matching tool row", () => {
    const state = drive([
      {
        type: "tool_call",
        id: "t1",
        name: "bash",
        input: { command: "git fetch" },
      },
      permEvent(),
      { type: "tool_result", toolCallId: "t1", name: "bash", content: "ok" },
    ]);
    const row = tools(state).find((r) => r.tool.id === "t1");
    expect(row?.tool.permission).toMatchObject({
      decision: "allow",
      source: "rule",
      scope: "session",
      reason: "user always (session) grant",
    });
  });

  it("ignores decisions for unknown or absent tool call ids", () => {
    const state = drive([
      { type: "tool_call", id: "t1", name: "bash", input: { command: "ls" } },
      permEvent({ toolCallId: "other" }),
      permEvent({ toolCallId: undefined }),
    ]);
    expect(tools(state).find((r) => r.tool.id === "t1")?.tool.permission).toBeUndefined();
  });

  it("survives replay ordering (decision before result)", () => {
    const events = [
      {
        type: "tool_call",
        id: "t1",
        name: "bash",
        input: { command: "git fetch" },
      },
      permEvent({ source: "classifier", scope: "auto" }),
      { type: "tool_result", toolCallId: "t1", name: "bash", content: "ok" },
    ] as Event[];
    const state = drive(events);
    expect(tools(state)[0]?.tool.permission?.source).toBe("classifier");
  });

  it("retires the matching pending prompt when a decision is adjudicated elsewhere", () => {
    let state = reducer(initialState("/repo"), {
      type: "session-opened",
      sessionId: "s1",
      agentMode: "agent",
      history: [],
    } as never);
    state = reducer(state, {
      type: "permission",
      req: {
        requestId: "perm-auto-unlocked",
        sessionId: "s1",
        toolName: "bash",
        input: { command: "npm test" },
        reason: "needs approval",
      },
    });
    expect(state.permissions).toHaveLength(1);
    state = reducer(state, {
      type: "event",
      event: permEvent({ requestId: "perm-auto-unlocked" }),
    });
    expect(state.permissions ?? []).toHaveLength(0);
    expect(state.permission).toBeUndefined();
  });
});
