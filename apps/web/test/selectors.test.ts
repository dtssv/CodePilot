import { describe, expect, it } from "vitest";

import type { Event } from "@codepilot/core";
import { initialState, reducer, type AppState } from "../src/state/reducer.js";
import {
  assistantTtftMs,
  currentActivity,
  dateBucket,
  deriveUsageMetrics,
  endsInError,
  formatCacheRatio,
  formatDuration,
  groupRows,
  lastUserPrompt,
  activePlan,
  planProgress,
  toolActiveVerb,
  toolCategory,
  toolFilePaths,
  toolTarget,
  toolVerb,
  sessionTouchedFiles,
  touchedFiles,
} from "../src/state/selectors.js";

function play(events: Event[], from: AppState = initialState()): AppState {
  return events.reduce((s, event) => reducer(s, { type: "event", event }), from);
}

const user = (id: string, text: string): Event => ({
  type: "message",
  id,
  role: "user",
  content: [{ type: "text", text }],
});
const assistant = (id: string, text: string): Event => ({
  type: "message",
  id,
  role: "assistant",
  content: text ? [{ type: "text", text }] : [],
});
const carrier = (id: string, reasoning: string): Event => ({
  type: "message",
  id,
  role: "assistant",
  content: [{ type: "reasoning", text: reasoning } as never],
});
const call = (id: string, name: string, input: unknown): Event => ({
  type: "tool_call",
  id,
  name,
  input,
});
const result = (id: string, name: string, content: string, isError = false): Event => ({
  type: "tool_result",
  toolCallId: id,
  name,
  content,
  isError,
});

describe("groupRows", () => {
  it("collapses consecutive tool calls into one step group and drops usage rows", () => {
    const s = play([
      user("u1", "hi"),
      call("t1", "read_file", { path: "a.ts" }),
      result("t1", "read_file", "x"),
      call("t2", "grep", { pattern: "foo" }),
      result("t2", "grep", "y"),
      { type: "usage", usage: { input: 10, output: 2 } },
      assistant("a1", "done"),
    ]);
    const blocks = groupRows(s.rows);
    expect(blocks.map((b) => b.kind)).toEqual(["message", "assistant_turn"]);
    const turn = blocks[1];
    expect(turn?.kind).toBe("assistant_turn");
    if (turn?.kind !== "assistant_turn") return;
    expect(turn.parts.map((p) => p.kind)).toEqual(["steps", "message"]);
    const steps = turn.parts[0];
    expect(steps?.kind === "steps" && steps.items.map((it) => (it.type === "tool" ? it.tool.id : "?"))).toEqual(["t1", "t2"]);
  });

  it("keeps reasoning-only carrier messages as interleaved thinking instead of dropping them", () => {
    const s = play([
      user("u1", "go"),
      carrier("a1", "first I should inspect the layout"),
      call("t1", "read_file", { path: "a.ts" }),
      result("t1", "read_file", "x"),
      carrier("a2", "now the config makes sense"),
      call("t2", "read_file", { path: "b.ts" }),
      result("t2", "read_file", "y"),
      assistant("a3", "all done"),
    ]);
    const blocks = groupRows(s.rows);
    const turn = blocks[1];
    expect(turn?.kind).toBe("assistant_turn");
    if (turn?.kind !== "assistant_turn") return;
    // One unbroken steps run: thinking interleaves with the tools it produced.
    expect(turn.parts.map((p) => p.kind)).toEqual(["steps", "message"]);
    const steps = turn.parts[0];
    if (steps?.kind !== "steps") throw new Error("expected steps");
    expect(steps.items.map((it) => it.type)).toEqual(["thinking", "tool", "thinking", "tool"]);
    const first = steps.items[0];
    expect(first?.type === "thinking" && first.text).toBe("first I should inspect the layout");
  });

  it("shows thinking before the commands when the durable log stored the tool calls first", () => {
    const carrierWithTool = (id: string, reasoning: string, toolId: string): Event => ({
      type: "message",
      id,
      role: "assistant",
      content: [
        { type: "reasoning", text: reasoning },
        {
          type: "tool_use",
          id: toolId,
          name: "read_file",
          input: { path: "a.ts" },
        },
      ],
    });
    const s = play([
      user("u1", "go"),
      call("t1", "read_file", { path: "a.ts" }),
      result("t1", "read_file", "x"),
      carrierWithTool("a1", "first I should inspect the layout", "t1"),
      call("t2", "read_file", { path: "b.ts" }),
      result("t2", "read_file", "y"),
      carrierWithTool("a2", "now the config makes sense", "t2"),
      assistant("a3", "all done"),
    ]);
    const blocks = groupRows(s.rows);
    const turn = blocks[1];
    expect(turn?.kind).toBe("assistant_turn");
    if (turn?.kind !== "assistant_turn") return;
    const steps = turn.parts[0];
    if (steps?.kind !== "steps") throw new Error("expected steps");
    expect(steps.items.map((it) => it.type)).toEqual(["thinking", "tool", "thinking", "tool"]);
    const first = steps.items[0];
    expect(first?.type === "thinking" && first.text).toBe("first I should inspect the layout");
  });

  it("still drops assistant messages that carry neither prose nor reasoning", () => {
    const s = play([user("u1", "go"), assistant("a1", ""), assistant("a2", "done")]);
    const blocks = groupRows(s.rows);
    const turn = blocks[1];
    expect(turn?.kind).toBe("assistant_turn");
    if (turn?.kind !== "assistant_turn") return;
    expect(turn.parts.map((p) => p.kind)).toEqual(["message"]);
  });

  it("keeps system notices inside the assistant turn instead of splitting it", () => {
    const s = play([
      user("u1", "go"),
      assistant("a1", "working"),
      {
        type: "system_notice",
        id: "notice_1",
        kind: "loop_detected",
        text: "[loop] repeated tool calls detected",
      },
      assistant("a2", "done"),
    ]);
    const blocks = groupRows(s.rows);
    expect(blocks.map((b) => b.kind)).toEqual(["message", "assistant_turn"]);
    const turn = blocks[1];
    expect(turn?.kind).toBe("assistant_turn");
    if (turn?.kind !== "assistant_turn") return;
    const notice = turn.parts.find((p) => p.kind === "row" && p.row.kind === "system_notice");
    expect(notice).toBeTruthy();
  });

  it("background completion notices render nothing and do not break the turn", () => {
    // The completion wake-up turn reports the outcome in prose; a strip
    // duplicating it (and flushing the turn so the report gets a fresh
    // avatar) made one task read as two disjoint bubbles.
    const s = play([
      user("u1", "go"),
      assistant("a1", "working"),
      {
        type: "system_notice",
        id: "notice_1",
        kind: "background_subagent_completion",
        text: "[background sub-agent sub_1 finished] objective: inspect",
      },
      assistant("a2", "done"),
    ]);
    const blocks = groupRows(s.rows);
    expect(blocks.map((b) => b.kind)).toEqual(["message", "assistant_turn"]);
    expect(blocks.some((b) => b.kind === "row")).toBe(false);
  });

  it("renders only the latest plan in full and hides plan tool steps", () => {
    const plan = (status: "pending" | "completed"): Event => ({
      type: "plan",
      steps: [{ id: "1", title: "Do it", status }],
    });
    const s = play([
      call("p1", "plan", { action: "update", steps: [] }),
      result("p1", "plan", "ok"),
      plan("pending"),
      assistant("a1", "working"),
      plan("completed"),
    ]);
    const blocks = groupRows(s.rows);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe("assistant_turn");
    const turn = blocks[0];
    if (turn?.kind !== "assistant_turn") return;
    expect(turn.parts.filter((p) => p.kind === "steps")).toHaveLength(0);
    const plans = turn.parts.filter((p) => p.kind === "plan");
    expect(plans.map((p) => p.kind === "plan" && p.latest)).toEqual([false, true]);
  });

  it("skips tool-only assistant messages with no text", () => {
    const s = play([user("u1", "go"), assistant("a1", ""), call("t1", "ls", { path: "." })]);
    expect(groupRows(s.rows).map((b) => b.kind)).toEqual(["message", "assistant_turn"]);
    const turn = groupRows(s.rows)[1];
    expect(turn?.kind === "assistant_turn" && turn.parts.map((p) => p.kind)).toEqual(["steps"]);
  });

  it("folds multi-step tool loops into one assistant turn (一问一答)", () => {
    const s = play([
      user("u1", "go"),
      assistant("a0", "</think>"),
      call("t1", "bash", { command: "echo" }),
      result("t1", "bash", "ok"),
      assistant("a1", "平均薪资是 14000。"),
    ]);
    const blocks = groupRows(s.rows);
    expect(blocks.map((b) => b.kind)).toEqual(["message", "assistant_turn"]);
    const turn = blocks[1];
    expect(turn?.kind).toBe("assistant_turn");
    if (turn?.kind !== "assistant_turn") return;
    expect(turn.parts.map((p) => p.kind)).toEqual(["steps", "message"]);
    const answer = turn.parts[1];
    expect(answer?.kind === "message" && answer.msg.text).toContain("14000");
  });
});

describe("retry events", () => {
  it("drop the discarded partial message and tool calls, keeping one notice", () => {
    let s = play([
      user("u1", "go"),
      {
        type: "message_delta",
        messageId: "m1",
        delta: { type: "text", text: "partial" },
      },
      call("t1", "ls", { path: "." }),
    ]);
    s = play(
      [
        {
          type: "retry",
          attempt: 1,
          maxAttempts: 2,
          delayMs: 1500,
          reason: "ECONNRESET",
          discardMessageId: "m1",
          discardToolCallIds: ["t1"],
        },
        {
          type: "retry",
          attempt: 2,
          maxAttempts: 2,
          delayMs: 3000,
          reason: "ECONNRESET",
        },
      ],
      s,
    );
    expect(s.rows.map((r) => r.kind)).toEqual(["message", "retry"]);
    const retry = s.rows[1];
    expect(retry?.kind === "retry" && retry.retry.attempt).toBe(2);
    expect(s.status).toBe("thinking");
  });

  it("clears 429 retry banners once the stream resumes", () => {
    let s = play([
      user("u1", "go"),
      {
        type: "retry",
        attempt: 1,
        maxAttempts: 8,
        delayMs: 2000,
        reason: "HTTP 429",
      },
    ]);
    expect(s.rows.some((r) => r.kind === "retry")).toBe(true);
    s = play(
      [
        {
          type: "message_delta",
          messageId: "m2",
          delta: { type: "text", text: "ok" },
        },
      ],
      s,
    );
    expect(s.rows.some((r) => r.kind === "retry")).toBe(false);
    expect(s.rows.some((r) => r.kind === "message" && r.msg.text === "ok")).toBe(true);
  });

  it("clears 429 banners even when a usage row sits after the retry", () => {
    let s = play([
      user("u1", "go"),
      {
        type: "retry",
        attempt: 1,
        maxAttempts: 8,
        delayMs: 2000,
        reason: "HTTP 429: 访问限制",
      },
      { type: "usage", usage: { input: 100, output: 1 } },
    ]);
    expect(s.rows.some((r) => r.kind === "retry")).toBe(true);
    s = play(
      [
        {
          type: "message_delta",
          messageId: "m2",
          delta: { type: "text", text: "done" },
        },
      ],
      s,
    );
    expect(s.rows.some((r) => r.kind === "retry")).toBe(false);
  });
});

describe("derived views", () => {
  it("activePlan falls back to the latest plan row when state.plan is empty", () => {
    const steps = [{ id: "1", title: "a", status: "in_progress" as const }];
    expect(activePlan([], [{ kind: "plan", steps, at: 1 }])).toEqual(steps);
    expect(activePlan([{ id: "2", title: "b", status: "pending" }], [{ kind: "plan", steps, at: 1 }])).toEqual([{ id: "2", title: "b", status: "pending" }]);
  });

  it("planProgress counts completed steps and finds the current one", () => {
    const p = planProgress([
      { id: "1", title: "a", status: "completed" },
      { id: "2", title: "b", status: "in_progress" },
      { id: "3", title: "c", status: "pending" },
    ]);
    expect(p).toMatchObject({ done: 1, total: 3, current: { id: "2" } });
  });

  it("touchedFiles merges edits per path and ignores failed writes", () => {
    const s = play([
      call("w1", "write_file", { path: "out.md", content: "a\nb\n" }),
      result("w1", "write_file", "ok"),
      call("e1", "edit_file", { path: "out.md", search: "a", replace: "A" }),
      result("e1", "edit_file", "ok"),
      call("w2", "write_file", { path: "denied.md", content: "x" }),
      result("w2", "write_file", "sandbox: refused", true),
    ]);
    const files = touchedFiles(s.rows);
    expect(files.map((f) => f.path)).toEqual(["out.md"]);
    expect(files[0]).toMatchObject({ kind: "written", edits: 2 });
  });

  it("touchedFiles does not re-add a full write when a later edit touches lines", () => {
    // New file: 10 lines written, then an edit that drops 3 and writes 10 back.
    // The file now holds 17 lines — not the 20 the per-call blocks sum to.
    const lines = (n: number, tag: string): string => Array.from({ length: n }, (_, i) => `${tag}${i}`).join("\n");
    const s = play([
      call("w1", "write_file", { path: "new.ts", content: lines(10, "l") }),
      result("w1", "write_file", "wrote new.ts"),
      call("e1", "edit_file", {
        path: "new.ts",
        search: lines(3, "l1"),
        replace: lines(10, "m"),
      }),
      result("e1", "edit_file", "applied 1 edit(s)"),
    ]);
    expect(touchedFiles(s.rows)[0]).toMatchObject({
      path: "new.ts",
      kind: "written",
      edits: 2,
      added: 17,
      removed: 0,
    });
  });

  it("touchedFiles collapses alternate path spellings and absolute paths under cwd", () => {
    const s = play([
      call("w1", "write_file", { path: "./docs\\plan.md", content: "a\nb\n" }),
      result("w1", "write_file", "ok"),
      call("e1", "edit_file", { path: "docs/plan.md", search: "a", replace: "A" }),
      result("e1", "edit_file", "ok"),
    ]);
    const cwd = process.platform === "win32" ? "C:\\repo" : "/repo";
    const files = touchedFiles(s.rows, cwd);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "docs/plan.md", edits: 2 });
  });

  it("touchedFiles expands a code_mode manifest into per-file entries", () => {
    const manifestResult: Event = {
      type: "tool_result",
      toolCallId: "cm1",
      name: "code_mode",
      content: "ok",
      structuredContent: {
        stdout: [],
        stderr: [],
        filesWritten: [
          { tool: "write_file", input: { path: "docs/a.md", content: "x\ny" } },
          {
            tool: "edit_file",
            input: { path: "src/b.ts", search: "o", replace: "p\nq" },
          },
        ],
      },
    } as unknown as Event;
    const s = play([
      call("cm1", "code_mode", {
        code: "await writeFile(); await editFile();",
      }),
      manifestResult,
    ]);
    const files = touchedFiles(s.rows);
    // per-file attribution, never the joined composite display path
    expect(files.map((f) => f.path).sort()).toEqual(["docs/a.md", "src/b.ts"]);
    const a = files.find((f) => f.path === "docs/a.md");
    const b = files.find((f) => f.path === "src/b.ts");
    expect(a).toMatchObject({ kind: "written", added: 2 });
    expect(b).toMatchObject({ kind: "edited", added: 2, removed: 1 });
  });

  it("sessionTouchedFiles prefers the authoritative ledger over loaded rows", () => {
    const s = play([call("w1", "write_file", { path: "tail.md", content: "a\n" }), result("w1", "write_file", "ok")]);
    const ledger = [
      {
        path: "old.md",
        kind: "written" as const,
        edits: 1,
        added: 1,
        removed: 0,
        lastAt: 1,
      },
    ];
    expect(sessionTouchedFiles(ledger, s.rows).map((f) => f.path)).toEqual(["old.md"]);
    expect(sessionTouchedFiles(undefined, s.rows).map((f) => f.path)).toEqual(["tail.md"]);
  });

  it("sessionTouchedFiles dedupes legacy authoritative entries with different spellings", () => {
    const cwd = process.platform === "win32" ? "C:\\repo" : "/repo";
    const ledger = [
      { path: "./docs/a.md", kind: "written" as const, edits: 1, added: 10, removed: 0, lastAt: 1 },
      { path: "docs\\a.md", kind: "edited" as const, edits: 1, added: 2, removed: 1, lastAt: 2 },
    ];
    const files = sessionTouchedFiles(ledger, [], cwd);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "docs/a.md", edits: 2 });
  });

  it("lastUserPrompt, currentActivity and endsInError read the tail", () => {
    const s = play([user("u1", "first"), user("u2", "second"), call("t1", "bash", { command: "npm test" })]);
    expect(lastUserPrompt(s.rows)).toBe("second");
    expect(currentActivity(s.rows)?.id).toBe("t1");
    const failed = play([{ type: "error", message: "boom", recoverable: false }], s);
    expect(endsInError(failed.rows)).toBe(true);
    expect(endsInError(s.rows)).toBe(false);
  });

  it("classifies tools and extracts their target", () => {
    expect(toolCategory("read_file")).toBe("read");
    expect(toolCategory("bash_output")).toBe("bash");
    expect(toolCategory("mcp__github__search_issues")).toBe("search");
    expect(toolCategory("something_else")).toBe("other");
    expect(toolTarget({ command: "ls   -la\n" })).toBe("ls -la");
    expect(toolTarget({ path: "src/a.ts" })).toBe("src/a.ts");
    expect(toolTarget({ x: 1 })).toBe("");
    // grep: prefer the pattern over a search-root path so failures are readable.
    expect(toolTarget({ pattern: "(?i)needle", path: "/Users/me/CodePilot" }, "grep")).toBe("(?i)needle");
    expect(toolTarget({ pattern: "(?i)needle", path: "/Users/me/CodePilot" })).toBe("/Users/me/CodePilot");
    const patch = ["*** Begin Patch", "*** Update File: src/a.ts", "*** Add File: src/b.ts", "*** End Patch"].join("\n");
    expect(toolTarget({ patch })).toBe("src/a.ts · + src/b.ts");
    expect(toolFilePaths({ patch })).toEqual(["src/a.ts", "src/b.ts"]);
    expect(toolVerb("apply_patch", { patch })).toBe("Edited");
    expect(
      toolVerb("apply_patch", {
        patch: "*** Begin Patch\n*** Add File: n.ts\n*** End Patch",
      }),
    ).toBe("Wrote");
    // task control actions are not "Delegated".
    expect(toolVerb("task", { action: "wait", session_id: "sub_abc" })).toBe("Waited for subtask");
    expect(toolVerb("task", { action: "interrupt", session_id: "sub_abc" })).toBe("Interrupted subtask");
    expect(toolVerb("task", { action: "list" })).toBe("Listed subtasks");
    expect(toolVerb("task", { objective: "do stuff" })).toBe("Delegated");
    expect(toolTarget({ action: "wait", session_id: "sub_abc" }, "task")).toBe("sub_abc");
  });

  it("does not label other task-category tools as delegations", () => {
    // goal loops, the shared board, skill loading and the task boundary all
    // carry the `task` category but never dispatch a sub-agent.
    expect(toolVerb("goal", { action: "status", status: "completed" })).toBe("Goal status");
    expect(toolVerb("goal", { action: "start", objective: "ship it" })).toBe("Started goal");
    expect(toolVerb("task_board", { action: "list" })).toBe("Listed board tasks");
    expect(toolVerb("task_board", { action: "claim", id: "t1" })).toBe("Claimed board task");
    expect(toolVerb("skill", { name: "review" })).toBe("Loaded skill");
    expect(toolVerb("start_new_task", { reason: "done" })).toBe("Started new task");
    // A delegation still reads as one; deferred orchestration tools get their
    // own labels instead of collapsing into the generic task verb.
    expect(toolVerb("task", { objective: "audit" })).toBe("Delegated");
    expect(toolVerb("team", { objective: "audit" })).toBe("Delegated");
    expect(toolVerb("task_team", { objective: "audit" })).toBe("Orchestrated team");
    expect(toolActiveVerb("task_team", { objective: "audit" })).toBe("Orchestrating team");
    expect(toolVerb("task_batch", { csv: "a,b\n1,2" })).toBe("Ran subagent batch");
    expect(toolActiveVerb("task_batch", { csv: "a,b\n1,2" })).toBe("Running subagent batch");
    // Subjects differ too: goal shows the objective/reason, board the task.
    expect(toolTarget({ action: "start", objective: "ship it" }, "goal")).toBe("ship it");
    expect(toolTarget({ action: "status", reason: "tests pass" }, "goal")).toBe("tests pass");
    expect(toolTarget({ action: "claim", id: "t1", title: "Board item" }, "task_board")).toBe("Board item");
    expect(toolTarget({ action: "list" }, "task_board")).toBe("");
  });

  it("formats durations and date buckets", () => {
    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(2300)).toBe("2.3s");
    expect(formatDuration(75_000)).toBe("1m15s");
    const now = new Date(2026, 9, 10, 15, 0).getTime();
    expect(dateBucket(now - 60_000, now)).toBe("Today");
    expect(dateBucket(now - 20 * 3_600_000, now)).toBe("Yesterday");
    expect(dateBucket(now - 3 * 86_400_000, now)).toBe("Earlier");
  });

  it("derives total / cache / ratio from exclusive normalized lanes", () => {
    const warmOpenAi = deriveUsageMetrics({
      input: 1000,
      output: 50,
      cacheRead: 800,
    });
    expect(warmOpenAi.total).toBe(1850);
    expect(warmOpenAi.cache).toBe(800);
    expect(warmOpenAi.cacheRatio).toBeCloseTo(800 / 1800);

    const mostlyCached = deriveUsageMetrics({
      input: 200,
      output: 40,
      cacheRead: 5000,
      cacheWrite: 100,
    });
    expect(mostlyCached.total).toBe(200 + 40 + 5000 + 100);
    expect(mostlyCached.cache).toBe(5100);
    expect(mostlyCached.cacheRatio).toBeCloseTo(5000 / (200 + 5000 + 100));
    expect(formatCacheRatio(mostlyCached.cacheRatio)).toBe("94%");
  });
});

describe("assistantTtftMs", () => {
  it("prefers the recorded per-request ttft over any live anchor", () => {
    // The core `request` event measured the provider stream itself; a live
    // firstTokenAt from a different anchor must not override it.
    expect(
      assistantTtftMs({
        id: "a1",
        role: "assistant",
        text: "",
        streaming: false,
        requestStartedAt: 1_000,
        firstTokenAt: 9_000,
        requestTiming: { ttftMs: 420, durationMs: 3_000 },
      }),
    ).toBe(420);
  });

  it("measures live TTFT from the current request, not the turn's user prompt", () => {
    // Second reply of a turn: the user asked at t=0 and tools ran until t=5000.
    // Its own request started at 6_000, first token at 6_300 → 300ms, not 6300.
    expect(
      assistantTtftMs({
        id: "a2",
        role: "assistant",
        text: "…",
        streaming: true,
        requestStartedAt: 6_000,
        firstTokenAt: 6_300,
      }),
    ).toBe(300);
  });

  it("returns undefined instead of falling back to the whole turn", () => {
    // Replayed history has no deltas and no request event: better to show
    // nothing than a number that is really the turn duration.
    expect(
      assistantTtftMs({
        id: "a3",
        role: "assistant",
        text: "done",
        streaming: false,
      }),
    ).toBeUndefined();
  });
});
