import { describe, expect, it } from "vitest";

import {
  buildToolInvocationCausalRows,
  buildToolInvocationLedger,
  buildToolInvocationTimelineScale,
  collapseToolInvocationCausalRows,
  filterToolInvocationLedger,
  formatToolInvocationLedger,
  parseToolInvocationLedgerQuery,
  selectToolInvocationCausalRows,
  toolInvocationLedgerEntryKey,
  toolInvocationTimelineSegment,
  type ToolInvocationLedgerEntry,
} from "@codepilot/session-store/invocationLedger.js";
import type { Event } from "../src/types.js";

describe("tool invocation ledger", () => {
  it("pairs canonical started and finished rows", () => {
    const rows = buildToolInvocationLedger([
      {
        type: "tool_invocation",
        invocationId: "call_1",
        name: "bash",
        phase: "started",
        ts: 10,
      },
      {
        type: "tool_invocation",
        invocationId: "call_1",
        name: "bash",
        phase: "finished",
        ok: true,
        durationMs: 4,
        ts: 14,
      },
    ] as Event[]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      invocationId: "call_1",
      outcome: "ok",
      recordKind: "canonical",
      startedAt: 10,
      finishedAt: 14,
      durationMs: 4,
    });
  });

  it("classifies canonical ok:false as an error even when older rows lack structured error metadata", () => {
    const rows = buildToolInvocationLedger([
      {
        type: "tool_invocation",
        invocationId: "call_old",
        name: "bash",
        phase: "started",
      },
      {
        type: "tool_invocation",
        invocationId: "call_old",
        name: "bash",
        phase: "finished",
        ok: false,
      },
    ] as Event[]);
    expect(rows[0]?.outcome).toBe("error");
  });

  it("uses the documented finished-without-started row as a pre-execution rejection", () => {
    const rows = buildToolInvocationLedger([
      {
        type: "tool_invocation",
        invocationId: "nested_1",
        parentToolCallId: "outer",
        name: "write_file",
        phase: "finished",
        ok: false,
        error: {
          code: "permission_denied",
          retryable: false,
          origin: "permission",
        },
      },
    ] as Event[]);
    expect(rows[0]).toMatchObject({
      outcome: "rejected",
      parentToolCallId: "outer",
    });
    expect(rows[0]?.error?.code).toBe("permission_denied");
  });

  it("folds a persisted discarded tool_call into its canonical superseded terminal row", () => {
    const rows = buildToolInvocationLedger([
      {
        type: "tool_call",
        id: "retry_1",
        name: "write_file",
        input: { path: "x" },
        ts: 1,
      },
      {
        type: "tool_invocation",
        invocationId: "retry_1",
        name: "write_file",
        phase: "finished",
        ok: false,
        error: { code: "superseded", retryable: true, origin: "runtime" },
        ts: 2,
      },
    ] as Event[]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      invocationId: "retry_1",
      outcome: "rejected",
      recordKind: "canonical",
      error: { code: "superseded", retryable: true },
    });
  });

  it("correlates durable permission decisions with their invocation without copying input", () => {
    const rows = buildToolInvocationLedger([
      {
        type: "tool_call",
        id: "call_perm",
        name: "bash",
        input: { command: "secret-command" },
        ts: 1,
      },
      {
        type: "permission_decision",
        invocationId: "call_perm",
        toolCallId: "call_perm",
        tool: "bash",
        decision: "deny",
        source: "user",
        scope: "once",
        reason: "user deny",
        cause: { kind: "mode" },
        matrixStep: "mode-network-sandbox-defaults",
        policyVersion: 3,
        inputHash: "sha256:abc123",
        ts: 2,
      },
      {
        type: "tool_invocation",
        invocationId: "call_perm",
        name: "bash",
        phase: "finished",
        ok: false,
        error: {
          code: "permission_denied",
          retryable: false,
          origin: "permission",
        },
        ts: 3,
      },
    ] as Event[]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.permission).toMatchObject({
      invocationId: "call_perm",
      decision: "deny",
      source: "user",
      scope: "once",
      cause: { kind: "mode" },
      matrixStep: "mode-network-sandbox-defaults",
      policyVersion: 3,
    });
    expect(JSON.stringify(rows[0]?.permission)).not.toContain("secret-command");
  });

  it("nested permission decision follows parentToolCallId correlation", () => {
    const rows = buildToolInvocationLedger([
      {
        type: "permission_decision",
        invocationId: "nested_perm",
        parentToolCallId: "outer_code",
        tool: "write_file",
        decision: "deny",
        source: "headless",
        scope: "once",
        cause: { kind: "mode" },
        policyVersion: 1,
        inputHash: "sha256:abc123",
        ts: 1,
      },
      {
        type: "tool_invocation",
        invocationId: "nested_perm",
        parentToolCallId: "outer_code",
        name: "write_file",
        phase: "finished",
        ok: false,
        error: {
          code: "permission_denied",
          retryable: false,
          origin: "permission",
        },
        ts: 2,
      },
    ] as Event[]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      invocationId: "nested_perm",
      parentToolCallId: "outer_code",
      permission: { decision: "deny", parentToolCallId: "outer_code" },
    });
  });

  it("rebuilds legacy rows from call/start/result events", () => {
    const rows = buildToolInvocationLedger([
      {
        type: "tool_call",
        id: "call_legacy",
        name: "read_file",
        input: {},
        ts: 1,
      },
      {
        type: "tool_started",
        toolCallId: "call_legacy",
        name: "read_file",
        ts: 2,
      },
      {
        type: "tool_result",
        toolCallId: "call_legacy",
        name: "read_file",
        content: "ok",
        ts: 3,
      },
    ] as Event[]);
    expect(rows[0]).toMatchObject({
      outcome: "ok",
      recordKind: "legacy",
      startedAt: 2,
      finishedAt: 3,
    });
  });

  it("classifies crash-sealed legacy rows as explicit unknown outcomes rather than ordinary tool errors", () => {
    const rows = buildToolInvocationLedger([
      { type: "tool_call", id: "call_crash", name: "write_file", input: {} },
      { type: "tool_started", toolCallId: "call_crash", name: "write_file" },
      {
        type: "tool_result",
        toolCallId: "call_crash",
        name: "write_file",
        content: "outcome unknown",
        isError: true,
        error: { code: "outcome_unknown", retryable: false, origin: "runtime" },
      },
    ] as Event[]);
    expect(rows[0]?.outcome).toBe("unknown_outcome");
  });

  it("flattens invocation rows relayed through sub-agent progress without losing provenance", () => {
    const rows = buildToolInvocationLedger([
      {
        type: "subagent",
        parentToolCallId: "task_call",
        index: 0,
        objective: "inspect",
        sessionId: "sub_1",
        event: {
          type: "tool_invocation",
          invocationId: "inner_1",
          name: "mcp__docs__search",
          phase: "started",
          invocation: {
            source: "mcp",
            mcpServer: "docs",
            mcpToolName: "search",
          },
        },
      },
    ] as Event[]);
    expect(rows[0]).toMatchObject({
      invocationId: "inner_1",
      subagentSessionId: "sub_1",
      subagentParentToolCallId: "task_call",
      outcome: "interrupted",
      invocation: { source: "mcp", mcpServer: "docs", mcpToolName: "search" },
    });
  });

  it("preserves the immediate parent session for nested sub-agent relays", () => {
    const rows = buildToolInvocationLedger([
      {
        type: "subagent",
        parentToolCallId: "task_outer",
        index: 0,
        objective: "outer",
        sessionId: "sub_outer",
        event: {
          type: "subagent",
          parentToolCallId: "task_inner",
          index: 0,
          objective: "inner",
          sessionId: "sub_inner",
          event: {
            type: "tool_invocation",
            invocationId: "inner_call",
            name: "read_file",
            phase: "started",
          },
        },
      },
    ] as Event[]);
    expect(rows[0]).toMatchObject({
      invocationId: "inner_call",
      subagentSessionId: "sub_inner",
      subagentParentSessionId: "sub_outer",
      subagentParentToolCallId: "task_inner",
    });
  });
});

describe("formatToolInvocationLedger", () => {
  it("renders outcome counts, nesting, provenance, and recovery semantics without inputs", () => {
    const text = formatToolInvocationLedger([
      {
        invocationId: "outer",
        name: "code_mode",
        outcome: "interrupted",
        recordKind: "canonical",
      },
      {
        invocationId: "nested_1",
        parentToolCallId: "outer",
        name: "write_file",
        outcome: "interrupted",
        recordKind: "canonical",
        durationMs: 7,
        error: { code: "outcome_unknown", retryable: false, origin: "runtime" },
      },
      {
        invocationId: "mcp_1",
        name: "mcp__docs__search",
        outcome: "ok",
        recordKind: "canonical",
        invocation: { source: "mcp", mcpServer: "docs", mcpToolName: "search" },
      },
    ]);
    expect(text).toContain("Tool invocations: 3");
    expect(text).toContain("interrupted 2");
    expect(text).toContain("↳ [interrupted] write_file");
    expect(text).toContain("outcome_unknown · verify-before-replay");
    expect(text).toContain("Recovery attention:");
    expect(text).toContain("verify before replay: code_mode[outer], write_file[nested_1]");
    expect(text).toContain("mcp:docs");
    expect(text).not.toContain("input");
  });
});

it("links relayed sub-agent rows to the real persisted task invocation", () => {
  const entries = buildToolInvocationLedger([
    {
      type: "tool_invocation",
      invocationId: "task_call",
      name: "task",
      phase: "started",
      ts: 1,
    },
    {
      type: "subagent",
      parentToolCallId: "task_call",
      index: 0,
      objective: "inspect",
      sessionId: "sub_1",
      event: {
        type: "tool_invocation",
        invocationId: "inner_1",
        name: "bash",
        phase: "started",
        ts: 2,
      },
    },
    {
      type: "tool_invocation",
      invocationId: "task_call",
      name: "task",
      phase: "finished",
      ok: true,
      ts: 3,
    },
  ] as Event[]);
  const rows = selectToolInvocationCausalRows(entries, {});
  expect(rows.map((r) => [r.entry.invocationId, r.depth, r.relation])).toEqual([
    ["task_call", 0, "root"],
    ["inner_1", 1, "subagent"],
  ]);
});

describe("invocation timeline waterfall", () => {
  it("computes a shared scale and input-free timing segments", () => {
    const entries = [
      {
        invocationId: "a",
        name: "task",
        outcome: "ok" as const,
        recordKind: "canonical" as const,
        startedAt: 100,
        finishedAt: 200,
      },
      {
        invocationId: "b",
        name: "bash",
        outcome: "ok" as const,
        recordKind: "canonical" as const,
        startedAt: 125,
        finishedAt: 150,
      },
    ];
    const scale = buildToolInvocationTimelineScale(entries);
    expect(scale).toEqual({ startAt: 100, endAt: 200, spanMs: 100 });
    expect(toolInvocationTimelineSegment(entries[1]!, scale!)).toMatchObject({
      leftPct: 25,
      widthPct: 25,
    });
  });

  it("does not imply unfinished invocations are still running", () => {
    const scale = { startAt: 100, endAt: 200, spanMs: 100 };
    expect(
      toolInvocationTimelineSegment(
        {
          invocationId: "open",
          name: "bash",
          outcome: "incomplete",
          recordKind: "canonical",
          startedAt: 120,
        },
        scale,
      ),
    ).toBeUndefined();
  });

  it("keeps zero-duration rows visible without moving their start position", () => {
    const scale = { startAt: 100, endAt: 200, spanMs: 100 };
    expect(
      toolInvocationTimelineSegment(
        {
          invocationId: "instant",
          name: "read_file",
          outcome: "ok",
          recordKind: "canonical",
          startedAt: 150,
          finishedAt: 150,
        },
        scale,
      ),
    ).toEqual({ leftPct: 50, widthPct: 0.5 });
  });
});

describe("causal invocation rows", () => {
  const row = (partial: Partial<ToolInvocationLedgerEntry> & Pick<ToolInvocationLedgerEntry, "invocationId" | "name">): ToolInvocationLedgerEntry => ({
    outcome: "ok",
    recordKind: "canonical",
    ...partial,
  });

  it("orders sub-agent and nested rows as a deterministic causal tree", () => {
    const rows = buildToolInvocationCausalRows([
      row({ invocationId: "unrelated", name: "read_file" }),
      row({ invocationId: "task_1", name: "task" }),
      row({
        invocationId: "inner_root",
        name: "bash",
        subagentSessionId: "sub_1",
        subagentParentToolCallId: "task_1",
      }),
      row({
        invocationId: "nested_1",
        name: "write_file",
        parentToolCallId: "inner_root",
        subagentSessionId: "sub_1",
        subagentParentToolCallId: "task_1",
      }),
    ]);

    expect(rows.map((r) => [r.entry.invocationId, r.depth, r.relation])).toEqual([
      ["unrelated", 0, "root"],
      ["task_1", 0, "root"],
      ["inner_root", 1, "subagent"],
      ["nested_1", 2, "nested"],
    ]);
    expect(rows[1]?.childCount).toBe(1);
    expect(rows[2]?.childCount).toBe(1);
  });

  it("projects pathologically deep chains without recursive stack overflow", () => {
    const entries = [row({ invocationId: "n0", name: "root" })];
    for (let i = 1; i < 5000; i++) {
      entries.push(
        row({
          invocationId: `n${i}`,
          name: "nested",
          parentToolCallId: `n${i - 1}`,
        }),
      );
    }
    const rows = buildToolInvocationCausalRows(entries);
    expect(rows).toHaveLength(5000);
    expect(rows[4999]?.depth).toBe(4999);
  });

  it("marks missing causal parents as orphans instead of pretending they are roots", () => {
    const rows = buildToolInvocationCausalRows([
      row({
        invocationId: "child",
        name: "write_file",
        parentToolCallId: "missing",
      }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      depth: 0,
      relation: "orphan",
      childCount: 0,
    });
  });

  it("collapses descendant subtrees without reordering or dropping sibling roots", () => {
    const causal = buildToolInvocationCausalRows([
      row({ invocationId: "parent", name: "task" }),
      row({
        invocationId: "child",
        name: "bash",
        subagentParentToolCallId: "parent",
        subagentSessionId: "sub_1",
      }),
      row({
        invocationId: "grandchild",
        name: "write_file",
        parentToolCallId: "child",
        subagentSessionId: "sub_1",
      }),
      row({ invocationId: "next", name: "read_file" }),
    ]);
    const collapsed = collapseToolInvocationCausalRows(causal, new Set([toolInvocationLedgerEntryKey(causal[0]!.entry)]));
    expect(collapsed.map((r) => r.entry.invocationId)).toEqual(["parent", "next"]);
    expect(collapsed[0]).toMatchObject({
      collapsed: true,
      hiddenDescendants: 2,
    });
  });

  it("breaks causal cycles deterministically instead of recursing or dropping evidence", () => {
    const rows = buildToolInvocationCausalRows([
      row({ invocationId: "a", name: "read_file", parentToolCallId: "b" }),
      row({ invocationId: "b", name: "write_file", parentToolCallId: "a" }),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.relation === "orphan")).toHaveLength(1);
    expect(rows.filter((r) => r.relation === "nested")).toHaveLength(1);
  });

  it("keeps unmatched ancestors as context for semantic filters", () => {
    const entries = [
      row({ invocationId: "task_1", name: "task" }),
      row({
        invocationId: "inner_root",
        name: "bash",
        outcome: "interrupted",
        subagentSessionId: "sub_1",
        subagentParentToolCallId: "task_1",
      }),
    ];
    const rows = selectToolInvocationCausalRows(entries, {
      outcome: "interrupted",
    });
    expect(rows.map((r) => [r.entry.invocationId, r.matched, r.depth])).toEqual([
      ["task_1", false, 0],
      ["inner_root", true, 1],
    ]);
  });

  it("expands ancestors for a limit-only selection instead of rendering avoidable orphans", () => {
    const entries = [
      row({ invocationId: "parent", name: "task" }),
      row({
        invocationId: "child",
        name: "bash",
        subagentParentToolCallId: "parent",
        subagentSessionId: "sub_1",
      }),
    ];
    const rows = selectToolInvocationCausalRows(entries, { limit: 1 });
    expect(rows.map((r) => [r.entry.invocationId, r.relation, r.matched])).toEqual([
      ["parent", "root", false],
      ["child", "subagent", true],
    ]);
  });

  it("applies limit to matching rows before expanding ancestors", () => {
    const entries = [
      row({ invocationId: "parent_a", name: "task" }),
      row({
        invocationId: "a",
        name: "bash",
        outcome: "error",
        subagentParentToolCallId: "parent_a",
        subagentSessionId: "sub_a",
      }),
      row({ invocationId: "parent_b", name: "task" }),
      row({
        invocationId: "b",
        name: "bash",
        outcome: "error",
        subagentParentToolCallId: "parent_b",
        subagentSessionId: "sub_b",
      }),
    ];
    const rows = selectToolInvocationCausalRows(entries, {
      outcome: "error",
      limit: 1,
    });
    expect(rows.map((r) => r.entry.invocationId)).toEqual(["parent_b", "b"]);
    expect(rows.map((r) => r.matched)).toEqual([false, true]);
  });
});

describe("parse/filterToolInvocationLedger", () => {
  it("parses outcome, limit, and metadata-only text filters", () => {
    const query = parseToolInvocationLedgerQuery("--interrupted --limit=3 write_file");
    expect(query).toEqual({
      outcome: "interrupted",
      limit: 3,
      text: "write_file",
    });
    const rows = [
      {
        invocationId: "a",
        name: "write_file",
        outcome: "interrupted" as const,
        recordKind: "canonical" as const,
      },
      {
        invocationId: "b",
        name: "read_file",
        outcome: "interrupted" as const,
        recordKind: "canonical" as const,
      },
      {
        invocationId: "c",
        name: "write_file",
        outcome: "ok" as const,
        recordKind: "canonical" as const,
      },
    ];
    expect(filterToolInvocationLedger(rows, query).map((row) => row.invocationId)).toEqual(["a"]);
  });

  it("parses the explicit unknown-outcome filter", () => {
    expect(parseToolInvocationLedgerQuery("--unknown-outcome write_file")).toEqual({
      outcome: "unknown_outcome",
      text: "write_file",
    });
    const rows = [
      {
        invocationId: "a",
        name: "write_file",
        outcome: "unknown_outcome" as const,
        recordKind: "canonical" as const,
      },
      {
        invocationId: "b",
        name: "write_file",
        outcome: "interrupted" as const,
        recordKind: "canonical" as const,
      },
    ];
    expect(filterToolInvocationLedger(rows, parseToolInvocationLedgerQuery("--unknown-outcome write_file")).map((row) => row.invocationId)).toEqual(["a"]);
  });

  it("applies limit to the most recent matching rows", () => {
    const rows = [
      {
        invocationId: "a",
        name: "read_file",
        outcome: "ok" as const,
        recordKind: "canonical" as const,
      },
      {
        invocationId: "b",
        name: "write_file",
        outcome: "ok" as const,
        recordKind: "canonical" as const,
      },
      {
        invocationId: "c",
        name: "bash",
        outcome: "ok" as const,
        recordKind: "canonical" as const,
      },
    ];
    expect(filterToolInvocationLedger(rows, { limit: 2 }).map((row) => row.invocationId)).toEqual(["b", "c"]);
    expect(filterToolInvocationLedger(rows, parseToolInvocationLedgerQuery("--all"))).toHaveLength(3);
  });
});
