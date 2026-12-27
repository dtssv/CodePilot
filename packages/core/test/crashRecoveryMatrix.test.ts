import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { Session } from "@codepilot/session/session.js";
import { SESSIONS_DIR, sessionPath } from "@codepilot/session/sessionUtils.js";
import type { AuditRecord } from "@codepilot/telemetry/audit.js";
import type { CodepilotConfig, Event } from "../src/types.js";

const silentProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock",
  smallModel: "mock",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "done", finishReason: "stop" };
  },
};

function seed(id: string, events: Event[]): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(sessionPath(id), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
}

function persisted(id: string): Event[] {
  return readFileSync(sessionPath(id), "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Event);
}

function toolUseMessage(id: string, calls: Array<{ id: string; name: string }>): Event {
  return {
    type: "message",
    id,
    role: "assistant",
    content: calls.map((call) => ({
      type: "tool_use" as const,
      id: call.id,
      name: call.name,
      input: {},
    })),
  };
}

function cleanup(id: string): void {
  for (const suffix of ["jsonl", "title", "cwd", "state", "history.md"]) {
    const path = join(SESSIONS_DIR, `${id}.${suffix}`);
    if (existsSync(path)) rmSync(path, { force: true });
  }
}

describe("crash recovery matrix", () => {
  let dir = "";
  let session: Session | undefined;
  const ids: string[] = [];

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const id of ids) cleanup(id);
    ids.length = 0;
  });

  async function load(events: Event[], tag: string, configExtra: Partial<CodepilotConfig> = {}): Promise<{ id: string; events: Event[]; session: Session }> {
    dir = mkdtempSync(join(tmpdir(), "crash-matrix-"));
    const id = `crash_${tag}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    ids.push(id);
    seed(id, events);
    session = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        stopVerify: "off",
        ...configExtra,
      },
      model: "mock",
      provider: silentProvider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    return { id, events: persisted(id), session };
  }

  function resultsFor(events: Event[], callId: string) {
    return events.filter((e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result" && e.toolCallId === callId);
  }

  it("seals mixed never-started, safe-read started, and mutating started calls with distinct retry semantics", async () => {
    const calls = [
      { id: "call_wait", name: "write_file" },
      { id: "call_read", name: "read_file" },
      { id: "call_write", name: "write_file" },
    ];
    const { events } = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", calls),
        ...calls.map((call) => ({
          type: "tool_call" as const,
          id: call.id,
          name: call.name,
          input: {},
        })),
        { type: "tool_started", toolCallId: "call_read", name: "read_file" },
        { type: "tool_started", toolCallId: "call_write", name: "write_file" },
        { type: "status", status: "running" },
      ],
      "mixed",
    );

    expect(resultsFor(events, "call_wait")).toHaveLength(1);
    expect(resultsFor(events, "call_wait")[0]?.error).toEqual({
      code: "interrupted",
      retryable: true,
      origin: "runtime",
    });
    expect(resultsFor(events, "call_read")[0]?.error).toEqual({
      code: "interrupted",
      retryable: true,
      origin: "runtime",
    });
    expect(resultsFor(events, "call_write")[0]?.error).toEqual({
      code: "outcome_unknown",
      retryable: false,
      origin: "runtime",
    });

    const ledger = session?.introspection.getToolInvocationLedger() ?? [];
    expect(ledger.find((row) => row.invocationId === "call_wait")?.outcome).toBe("interrupted");
    expect(ledger.find((row) => row.invocationId === "call_read")?.outcome).toBe("interrupted");
    expect(ledger.find((row) => row.invocationId === "call_write")?.outcome).toBe("unknown_outcome");
  });

  it("seals a model-visible tool_use even when the mirror tool_call event never reached disk", async () => {
    const { events } = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", [{ id: "call_mirror_missing", name: "read_file" }]),
        { type: "status", status: "running" },
      ],
      "mirror",
    );

    const sealed = resultsFor(events, "call_mirror_missing");
    expect(sealed).toHaveLength(1);
    expect(sealed[0]?.name).toBe("read_file");
    expect(sealed[0]?.error?.code).toBe("interrupted");
  });

  it("treats waiting_permission as an interrupted execution and seals unanswered calls", async () => {
    const { events } = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", [{ id: "call_perm", name: "write_file" }]),
        { type: "tool_call", id: "call_perm", name: "write_file", input: {} },
        { type: "status", status: "waiting_permission" },
      ],
      "permission",
    );

    expect(resultsFor(events, "call_perm")).toHaveLength(1);
    expect(resultsFor(events, "call_perm")[0]?.error).toEqual({
      code: "interrupted",
      retryable: true,
      origin: "runtime",
    });
    expect(
      [...events].reverse().find((e) => e.type === "status")?.type === "status" &&
        ([...events].reverse().find((e) => e.type === "status") as Extract<Event, { type: "status" }>).status,
    ).toBe("idle");
  });

  it("seals unfinished nested code_mode invocations with replay-aware outcome semantics", async () => {
    const { events, session: loaded } = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", [{ id: "outer_code", name: "code_mode" }]),
        { type: "tool_call", id: "outer_code", name: "code_mode", input: {} },
        { type: "tool_started", toolCallId: "outer_code", name: "code_mode" },
        {
          type: "tool_invocation",
          invocationId: "nested_read",
          parentToolCallId: "outer_code",
          name: "read_file",
          phase: "started",
          invocation: { source: "builtin" },
        },
        {
          type: "tool_invocation",
          invocationId: "nested_write",
          parentToolCallId: "outer_code",
          name: "write_file",
          phase: "started",
          invocation: { source: "builtin" },
        },
        { type: "status", status: "running" },
      ],
      "nested",
    );

    const rows = events.filter((e): e is Extract<Event, { type: "tool_invocation" }> => e.type === "tool_invocation" && e.phase === "finished");
    expect(rows.find((row) => row.invocationId === "nested_read")?.error).toEqual({
      code: "interrupted",
      retryable: true,
      origin: "runtime",
    });
    expect(rows.find((row) => row.invocationId === "nested_write")?.error).toEqual({
      code: "outcome_unknown",
      retryable: false,
      origin: "runtime",
    });

    const recovery = loaded.lifecycle.getInterruptedRecovery();
    expect(recovery?.sealedNestedInvocations).toEqual([
      expect.objectContaining({
        invocationId: "nested_read",
        parentToolCallId: "outer_code",
        name: "read_file",
      }),
      expect.objectContaining({
        invocationId: "nested_write",
        parentToolCallId: "outer_code",
        name: "write_file",
      }),
    ]);
    const ledger = loaded.introspection.getToolInvocationLedger();
    expect(ledger.find((row) => row.invocationId === "nested_read")?.outcome).toBe("interrupted");
    expect(ledger.find((row) => row.invocationId === "nested_write")?.outcome).toBe("unknown_outcome");
    const prompt = loaded.introspection.getSystemPrompt()?.full ?? "";
    expect(prompt).toContain("Interrupted nested invocations (safe to re-run): read_file[nested_read←outer_code]");
    expect(prompt).toContain("Interrupted nested invocations requiring verification before replay: write_file[nested_write←outer_code]");
  });

  it("closes an unfinished top-level canonical invocation when sealing the matching tool call", async () => {
    const { events } = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", [{ id: "call_direct", name: "write_file" }]),
        { type: "tool_call", id: "call_direct", name: "write_file", input: {} },
        { type: "tool_started", toolCallId: "call_direct", name: "write_file" },
        {
          type: "tool_invocation",
          invocationId: "call_direct",
          name: "write_file",
          phase: "started",
        },
        { type: "status", status: "running" },
      ],
      "directcanonical",
    );

    const finished = events.filter(
      (e): e is Extract<Event, { type: "tool_invocation" }> => e.type === "tool_invocation" && e.invocationId === "call_direct" && e.phase === "finished",
    );
    expect(finished).toHaveLength(1);
    expect(finished[0]?.error).toEqual({
      code: "outcome_unknown",
      retryable: false,
      origin: "runtime",
    });
  });

  it("uses an already-persisted real tool_result when closing a direct canonical invocation", async () => {
    const { events } = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", [{ id: "call_completed", name: "read_file" }]),
        {
          type: "tool_call",
          id: "call_completed",
          name: "read_file",
          input: {},
        },
        {
          type: "tool_started",
          toolCallId: "call_completed",
          name: "read_file",
        },
        {
          type: "tool_invocation",
          invocationId: "call_completed",
          name: "read_file",
          phase: "started",
        },
        {
          type: "tool_result",
          toolCallId: "call_completed",
          name: "read_file",
          content: "real result",
          isError: false,
        },
        { type: "status", status: "running" },
      ],
      "canonicalrealresult",
    );

    const finished = events.filter(
      (e): e is Extract<Event, { type: "tool_invocation" }> => e.type === "tool_invocation" && e.invocationId === "call_completed" && e.phase === "finished",
    );
    expect(finished).toHaveLength(1);
    expect(finished[0]?.ok).toBe(true);
    expect(finished[0]?.error).toBeUndefined();
  });

  it("writes recovery-sealed invocation rows to the structured audit log", async () => {
    const auditDir = mkdtempSync(join(tmpdir(), "crash-audit-"));
    try {
      const loaded = await load(
        [
          {
            type: "message",
            id: "u",
            role: "user",
            content: [{ type: "text", text: "run" }],
          },
          toolUseMessage("a", [{ id: "outer_audit", name: "code_mode" }]),
          {
            type: "tool_call",
            id: "outer_audit",
            name: "code_mode",
            input: {},
          },
          {
            type: "tool_started",
            toolCallId: "outer_audit",
            name: "code_mode",
          },
          {
            type: "tool_invocation",
            invocationId: "nested_audit",
            parentToolCallId: "outer_audit",
            name: "write_file",
            phase: "started",
          },
          { type: "status", status: "running" },
        ],
        "audit",
        { audit: { dir: auditDir } },
      );
      await loaded.session.lifecycle.dispose();
      session = undefined;
      const records = readdirSync(auditDir)
        .filter((file) => file.endsWith(".jsonl"))
        .flatMap((file) => readFileSync(join(auditDir, file), "utf-8").trim().split("\n").filter(Boolean))
        .map((line) => JSON.parse(line) as AuditRecord);
      const sealed = records.find((r) => r.type === "tool_invocation" && r.invocationId === "nested_audit" && r.phase === "finished");
      expect(sealed).toMatchObject({
        parentToolCallId: "outer_audit",
        tool: "write_file",
        isError: true,
        toolError: {
          code: "outcome_unknown",
          retryable: false,
          origin: "runtime",
        },
      });
    } finally {
      rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it("seals sub-agent relayed invocations in their own session scope", async () => {
    const { events, session: loaded } = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        {
          type: "subagent",
          parentToolCallId: "task_call",
          index: 0,
          objective: "inspect",
          sessionId: "sub_crash",
          event: {
            type: "tool_invocation",
            invocationId: "inner_nested",
            name: "write_file",
            phase: "started",
            invocation: { source: "builtin" },
          },
        },
        { type: "status", status: "running" },
      ],
      "subagent",
    );

    const terminal = events.filter((e) => e.type === "tool_invocation" && e.invocationId === "inner_nested" && e.phase === "finished");
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({
      subagentSessionId: "sub_crash",
      subagentParentToolCallId: "task_call",
      error: { code: "outcome_unknown", retryable: false, origin: "runtime" },
    });
    const row = loaded.introspection.getToolInvocationLedger().find((entry) => entry.invocationId === "inner_nested");
    expect(row).toMatchObject({
      outcome: "unknown_outcome",
      subagentSessionId: "sub_crash",
      subagentParentToolCallId: "task_call",
      error: { code: "outcome_unknown", retryable: false },
    });
  });

  it("does not seal twice across repeated recovery loads", async () => {
    const first = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", [{ id: "call_once", name: "write_file" }]),
        { type: "tool_call", id: "call_once", name: "write_file", input: {} },
        { type: "status", status: "running" },
      ],
      "twice",
    );
    await first.session.lifecycle.dispose();
    session = undefined;

    const second = new Session(first.id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        stopVerify: "off",
      },
      model: "mock",
      provider: silentProvider,
      pluginRuntimes: false,
    });
    session = second;
    await second.lifecycle.init();
    expect(resultsFor(persisted(first.id), "call_once")).toHaveLength(1);
  });

  it("does not duplicate canonical invocation sealing across repeated recovery loads", async () => {
    const first = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", [{ id: "outer_repeat", name: "code_mode" }]),
        { type: "tool_call", id: "outer_repeat", name: "code_mode", input: {} },
        { type: "tool_started", toolCallId: "outer_repeat", name: "code_mode" },
        {
          type: "tool_invocation",
          invocationId: "nested_repeat",
          parentToolCallId: "outer_repeat",
          name: "write_file",
          phase: "started",
        },
        { type: "status", status: "running" },
      ],
      "canonicaltwice",
    );
    await first.session.lifecycle.dispose();
    session = undefined;

    const second = new Session(first.id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        stopVerify: "off",
      },
      model: "mock",
      provider: silentProvider,
      pluginRuntimes: false,
    });
    session = second;
    await second.lifecycle.init();
    const finished = persisted(first.id).filter((e) => e.type === "tool_invocation" && e.invocationId === "nested_repeat" && e.phase === "finished");
    expect(finished).toHaveLength(1);
  });
  it("does not reseal a streamed tool_call already terminally audited as superseded", async () => {
    const { events } = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        { type: "tool_call", id: "retry_1", name: "write_file", input: {} },
        {
          type: "tool_invocation",
          invocationId: "retry_1",
          name: "write_file",
          phase: "finished",
          ok: false,
          error: { code: "superseded", retryable: true, origin: "runtime" },
        },
        { type: "status", status: "running" },
      ],
      "supersededraw",
    );

    expect(resultsFor(events, "retry_1")).toHaveLength(0);
    const row = session?.introspection.getToolInvocationLedger().find((entry) => entry.invocationId === "retry_1");
    expect(row).toMatchObject({
      outcome: "rejected",
      error: { code: "superseded", retryable: true },
    });
  });

  it("still pairs an assistant tool_use whose canonical terminal row landed before crash", async () => {
    const { events } = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", [{ id: "steered_1", name: "write_file" }]),
        {
          type: "tool_invocation",
          invocationId: "steered_1",
          name: "write_file",
          phase: "finished",
          ok: false,
          error: { code: "superseded", retryable: true, origin: "user" },
        },
        { type: "status", status: "running" },
      ],
      "supersededassistant",
    );

    expect(resultsFor(events, "steered_1")).toHaveLength(1);
    expect(resultsFor(events, "steered_1")[0]?.error).toEqual({
      code: "superseded",
      retryable: true,
      origin: "user",
    });
  });

  it("seals an unfinished nested sub-agent invocation without copying the objective", async () => {
    const { events } = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", [{ id: "task_outer", name: "task" }]),
        { type: "tool_call", id: "task_outer", name: "task", input: {} },
        { type: "tool_started", toolCallId: "task_outer", name: "task" },
        {
          type: "subagent",
          parentToolCallId: "task_outer",
          index: 0,
          objective: "outer objective must not be copied",
          sessionId: "sub_outer",
          runSeq: 1,
          event: {
            type: "tool_invocation",
            invocationId: "task_inner",
            name: "task",
            phase: "started",
            invocation: { source: "builtin" },
          },
        },
        {
          type: "subagent",
          parentToolCallId: "task_outer",
          index: 0,
          objective: "outer objective must not be copied",
          sessionId: "sub_outer",
          runSeq: 1,
          event: {
            type: "subagent",
            parentToolCallId: "task_inner",
            index: 0,
            objective: "inner objective must not be copied",
            sessionId: "sub_inner",
            runSeq: 2,
            event: {
              type: "tool_invocation",
              invocationId: "inner_write",
              name: "write_file",
              phase: "started",
              invocation: { source: "builtin" },
            },
          },
        },
        { type: "status", status: "running" },
      ],
      "nestedsubagent",
    );

    const terminal = events.filter((e) => e.type === "tool_invocation" && e.invocationId === "inner_write" && e.phase === "finished");
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({
      subagentSessionId: "sub_inner",
      subagentParentSessionId: "sub_outer",
      subagentParentToolCallId: "task_inner",
      ok: false,
      error: { code: "outcome_unknown", retryable: false, origin: "runtime" },
    });
    expect(JSON.stringify(terminal[0])).not.toContain("objective must not be copied");

    const row = session?.introspection.getToolInvocationLedger().find((entry) => entry.invocationId === "inner_write");
    expect(row).toMatchObject({
      outcome: "unknown_outcome",
      recordKind: "canonical",
      subagentSessionId: "sub_inner",
      subagentParentSessionId: "sub_outer",
      subagentParentToolCallId: "task_inner",
      error: { code: "outcome_unknown", retryable: false },
    });
    const prompt = session?.introspection.getSystemPrompt()?.full ?? "";
    expect(prompt).toContain("write_file[inner_write@sub_inner]");
  });

  it("does not duplicate a relayed sub-agent invocation seal across repeated recovery loads", async () => {
    const first = await load(
      [
        {
          type: "message",
          id: "u",
          role: "user",
          content: [{ type: "text", text: "run" }],
        },
        toolUseMessage("a", [{ id: "task_repeat", name: "task" }]),
        { type: "tool_call", id: "task_repeat", name: "task", input: {} },
        { type: "tool_started", toolCallId: "task_repeat", name: "task" },
        {
          type: "subagent",
          parentToolCallId: "task_repeat",
          index: 0,
          objective: "objective",
          sessionId: "sub_repeat",
          runSeq: 1,
          event: {
            type: "tool_invocation",
            invocationId: "repeat_write",
            name: "write_file",
            phase: "started",
            invocation: { source: "builtin" },
          },
        },
        { type: "status", status: "running" },
      ],
      "subagenttwice",
    );
    await first.session.lifecycle.dispose();
    session = undefined;

    const second = new Session(first.id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        stopVerify: "off",
      },
      model: "mock",
      provider: silentProvider,
      pluginRuntimes: false,
    });
    session = second;
    await second.lifecycle.init();
    const finished = persisted(first.id).filter((e) => e.type === "tool_invocation" && e.invocationId === "repeat_write" && e.phase === "finished");
    expect(finished).toHaveLength(1);
  });
});
