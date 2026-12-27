// Audit log: record mapping (event → AuditRecord), redaction-safe input
// summaries, and read/export round-trip.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLogger, readAuditLog, type AuditRecord } from "@codepilot/telemetry/audit.js";
import type { Event } from "@codepilot/contracts/events.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cp-audit-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function readRecords(): AuditRecord[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  return files.flatMap((f) =>
    readFileSync(join(dir, f), "utf-8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as AuditRecord),
  );
}

describe("AuditLogger", () => {
  it("creates a custom directory that does not exist yet", async () => {
    const nested = join(dir, "a", "b");
    const log = new AuditLogger("sess-x", { dir: nested });
    log.onEvent({ type: "tool_call", id: "t1", name: "bash", input: {} });
    await log.flushWrites();
    const files = readdirSync(nested).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
  });

  it("records tool_call with a redaction-safe input summary and correlates the result", async () => {
    const log = new AuditLogger("sess-1", { dir });
    const events: Event[] = [
      {
        type: "tool_call",
        id: "t1",
        name: "bash",
        input: { command: "ls -la /tmp" },
      },
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "bash",
        content: "a\nb\nc",
        isError: false,
      },
    ];
    for (const e of events) log.onEvent(e);
    await log.flushWrites();

    const recs = readRecords();
    const call = recs.find((r) => r.type === "tool_call");
    expect(call).toMatchObject({
      sessionId: "sess-1",
      tool: "bash",
      toolCallId: "t1",
      input: "ls -la /tmp",
    });
    const result = recs.find((r) => r.type === "tool_result");
    // tool name is carried over from the matching call id.
    expect(result).toMatchObject({
      tool: "bash",
      toolCallId: "t1",
      isError: false,
      resultChars: 5,
    });
  });

  it("records permission decision provenance without raw input", async () => {
    const log = new AuditLogger("sess-permission", { dir });
    log.onEvent({
      type: "permission_decision",
      invocationId: "tc_secret",
      toolCallId: "tc_secret",
      tool: "bash",
      decision: "allow",
      source: "user",
      scope: "session",
      reason: "user always (session) grant",
      cause: { kind: "mode" },
      matrixStep: "mode-network-sandbox-defaults",
      policyVersion: 4,
      inputHash: "sha256:abc123",
    });
    await log.flushWrites();
    const rec = readRecords().find((r) => r.type === "permission_decision");
    expect(rec).toMatchObject({
      tool: "bash",
      invocationId: "tc_secret",
      toolCallId: "tc_secret",
      decision: "allow",
      decisionSource: "user",
      decisionScope: "session",
      cause: { kind: "mode" },
      matrixStep: "mode-network-sandbox-defaults",
      policyVersion: 4,
      inputHash: "sha256:abc123",
    });
    expect(JSON.stringify(rec)).not.toContain("secret-command");
  });

  it("records compaction diagnostics without transcript content", async () => {
    const log = new AuditLogger("sess-compaction", { dir });
    log.onEvent({
      type: "compaction_diagnostic",
      trigger: "auto",
      phase: "summarize",
      implementation: "local-summary",
      reason: "summary error: upstream broken",
      tokensBefore: 1200,
      tokensAfter: 1200,
      cachePreserved: true,
      summaryFailure: {
        cause: "error",
        detail: "upstream broken",
        outcome: "aborted",
      },
    } as unknown as Event);
    await log.flushWrites();
    const rec = readRecords().find((r) => r.type === "compaction_diagnostic");
    expect(rec).toMatchObject({
      trigger: "auto",
      compactionPhase: "summarize",
      implementation: "local-summary",
      reason: "summary error: upstream broken",
      tokensBefore: 1200,
      tokensAfter: 1200,
      cachePreserved: true,
      summaryFailure: {
        cause: "error",
        detail: "upstream broken",
        outcome: "aborted",
      },
    });
  });

  it("records invocation provenance and structured tool errors", async () => {
    const log = new AuditLogger("sess-invocation", { dir });
    const invocation = {
      source: "mcp" as const,
      mcpServer: "docs",
      mcpToolName: "search",
    };
    log.onEvent({
      type: "tool_call",
      id: "t1",
      name: "mcp__docs__search",
      input: {},
      invocation,
    });
    log.onEvent({
      type: "tool_result",
      toolCallId: "t1",
      name: "mcp__docs__search",
      content: "failed",
      isError: true,
      error: { code: "outcome_unknown", retryable: false, origin: "runtime" },
      invocation,
    });
    await log.flushWrites();
    const recs = readRecords();
    expect(recs.find((r) => r.type === "tool_call")).toMatchObject({
      invocation,
    });
    expect(recs.find((r) => r.type === "tool_result")).toMatchObject({
      invocation,
      toolError: {
        code: "outcome_unknown",
        retryable: false,
        origin: "runtime",
      },
    });
  });

  it("records provider request telemetry without prompt content", async () => {
    const log = new AuditLogger("sess-request", { dir });
    log.onEvent({
      type: "request",
      startedAt: 1000,
      finishedAt: 1600,
      durationMs: 600,
      ttftMs: 120,
      model: "fallback-model",
      provider: "backup",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 7,
      cacheWriteTokens: 2,
      ok: true,
      systemNoticeIds: ["notice_a"],
    });
    log.onEvent({
      type: "request",
      startedAt: 2000,
      finishedAt: 2400,
      durationMs: 400,
      model: "primary-model",
      ok: false,
      failureKind: "transient",
    });
    await log.flushWrites();
    const recs = readRecords().filter((r) => r.type === "request");
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({
      provider: "backup",
      model: "fallback-model",
      durationMs: 600,
      ttftMs: 120,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 7,
      cacheWriteTokens: 2,
      ok: true,
      systemNoticeIds: ["notice_a"],
    });
    expect(recs[1]).toMatchObject({
      model: "primary-model",
      durationMs: 400,
      ok: false,
      failureKind: "transient",
    });
    expect(JSON.stringify(recs)).not.toContain("prompt");
  });

  it("records system notices and delivery receipts without notice text", async () => {
    const log = new AuditLogger("sess-notice", { dir });
    log.onEvent({
      type: "system_notice",
      id: "notice_a",
      kind: "background_subagent_completion",
      text: "sensitive completion text must stay out of audit",
    });
    log.onEvent({
      type: "request",
      startedAt: 1000,
      finishedAt: 1200,
      durationMs: 200,
      model: "mock",
      ok: true,
      systemNoticeIds: ["notice_a"],
    });
    await log.flushWrites();
    const recs = readRecords();
    expect(recs.find((r) => r.type === "system_notice")).toMatchObject({
      noticeId: "notice_a",
      noticeKind: "background_subagent_completion",
    });
    expect(recs.find((r) => r.type === "request")).toMatchObject({
      ok: true,
      systemNoticeIds: ["notice_a"],
    });
    expect(JSON.stringify(recs)).not.toContain("sensitive completion text");
  });

  it("records artifact replacement metadata for offload audit", async () => {
    const log = new AuditLogger("sess-artifact", { dir });
    log.onEvent({
      type: "content_replacement",
      ownerId: "call_1",
      target: "tool_result",
      artifactRef: "sha256:abc",
      bytes: 1024,
      tool: "bash",
    });
    await log.flushWrites();
    expect(readRecords().find((r) => r.type === "content_replacement")).toMatchObject({
      ownerId: "call_1",
      target: "tool_result",
      artifactRef: "sha256:abc",
      bytes: 1024,
      tool: "bash",
    });
  });

  it("records nested tool invocation lifecycle with parent correlation", async () => {
    const log = new AuditLogger("sess-nested", { dir });
    const invocation = {
      source: "mcp" as const,
      mcpServer: "docs",
      mcpToolName: "search",
    };
    log.onEvent({
      type: "tool_invocation",
      invocationId: "nested_1",
      parentToolCallId: "outer",
      name: "mcp__docs__search",
      phase: "started",
      invocation,
    });
    log.onEvent({
      type: "tool_invocation",
      invocationId: "nested_1",
      parentToolCallId: "outer",
      subagentSessionId: "sub_audit",
      subagentParentToolCallId: "task_audit",
      name: "mcp__docs__search",
      phase: "finished",
      invocation,
      ok: false,
      durationMs: 12,
      error: { code: "tool_crash", retryable: true, origin: "tool" },
    });
    await log.flushWrites();
    const recs = readRecords().filter((r) => r.type === "tool_invocation");
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({
      invocationId: "nested_1",
      parentToolCallId: "outer",
      phase: "started",
      invocation,
    });
    expect(recs[1]).toMatchObject({
      phase: "finished",
      subagentSessionId: "sub_audit",
      subagentParentToolCallId: "task_audit",
      isError: true,
      durationMs: 12,
      toolError: { code: "tool_crash", retryable: true, origin: "tool" },
    });
  });

  it("records relayed sub-agent tool rows with causal ids but not objectives", async () => {
    const log = new AuditLogger("sess-subagent", { dir });
    const wrap = (event: Event): Event => ({
      type: "subagent",
      parentToolCallId: "task_outer",
      index: 0,
      objective: "outer objective must stay out of audit",
      sessionId: "sub_outer",
      event: {
        type: "subagent",
        parentToolCallId: "task_inner",
        index: 0,
        objective: "inner objective must stay out of audit",
        sessionId: "sub_inner",
        event,
      },
    });
    log.onEvent(
      wrap({
        type: "tool_call",
        id: "call_inner",
        name: "bash",
        input: { command: "echo token=secret" },
      }),
    );
    log.onEvent(
      wrap({
        type: "tool_result",
        toolCallId: "call_inner",
        name: "bash",
        content: "ok",
        isError: false,
      }),
    );
    await log.flushWrites();
    const recs = readRecords();
    const call = recs.find((r) => r.type === "tool_call" && r.toolCallId === "call_inner");
    const result = recs.find((r) => r.type === "tool_result" && r.toolCallId === "call_inner");
    expect(call).toMatchObject({
      tool: "bash",
      subagentSessionId: "sub_inner",
      subagentParentSessionId: "sub_outer",
      subagentParentToolCallId: "task_inner",
    });
    expect(result).toMatchObject({
      tool: "bash",
      subagentSessionId: "sub_inner",
      subagentParentSessionId: "sub_outer",
      subagentParentToolCallId: "task_inner",
    });
    expect(JSON.stringify(recs)).not.toContain("objective must stay out of audit");
  });

  it("records hook execution audit without raw handler commands", async () => {
    const log = new AuditLogger("sess-hook", { dir });
    log.onEvent({
      type: "hook_execution",
      hookEvent: "PreToolUse",
      handlerType: "command",
      outcome: "blocked",
      durationMs: 8,
      exitCode: 2,
      subjectHash: "a".repeat(64),
      provenance: { kind: "plugin", name: "guardian" },
      tool: "bash",
    });
    await log.flushWrites();
    const rec = readRecords().find((r) => r.type === "hook_execution");
    expect(rec).toMatchObject({
      hookEvent: "PreToolUse",
      handlerType: "command",
      outcome: "blocked",
      exitCode: 2,
      subjectHash: "a".repeat(64),
      provenance: { kind: "plugin", name: "guardian" },
      tool: "bash",
    });
  });

  it("does not record secret-bearing full inputs — only the primary-arg summary", async () => {
    const log = new AuditLogger("sess-2", { dir });
    log.onEvent({
      type: "tool_call",
      id: "t1",
      name: "web_fetch",
      input: {
        url: "https://api.example.com",
        authorization: "Bearer SECRET-TOKEN-123",
      },
    });
    await log.flushWrites();
    const raw = readdirSync(dir)
      .map((f) => readFileSync(join(dir, f), "utf-8"))
      .join("");
    expect(raw).toContain("https://api.example.com");
    expect(raw).not.toContain("SECRET-TOKEN-123"); // non-primary keys are dropped
  });

  it("records net_proxy control evidence with counters and without secrets", async () => {
    const log = new AuditLogger("sess-net", { dir });
    const events: Event[] = [
      {
        type: "net_proxy",
        kind: "refusal",
        host: "evil.example",
        port: 443,
        ts: Date.now(),
      },
      {
        type: "net_proxy",
        kind: "tunnel",
        host: "api.github.com",
        port: 443,
        ts: Date.now(),
      },
      {
        type: "net_proxy",
        kind: "secret_failure",
        host: "api.github.com",
        header: "authorization",
        source: "command",
        attempts: 7,
        failures: 3,
        ts: Date.now(),
      },
    ];
    for (const e of events) log.onEvent(e);
    await log.flushWrites();

    const recs = readRecords().filter((r) => r.type === "net_proxy");
    expect(recs).toHaveLength(3);
    expect(recs[0]).toMatchObject({
      netProxyKind: "refusal",
      host: "evil.example",
      port: 443,
    });
    expect(recs[1]).toMatchObject({
      netProxyKind: "tunnel",
      host: "api.github.com",
    });
    expect(recs[2]).toMatchObject({
      netProxyKind: "secret_failure",
      host: "api.github.com",
      header: "authorization",
      secretSource: "command",
      attempts: 7,
      failures: 3,
    });
    // No field anywhere may carry a secret value — the event contract only
    // has host/header/counter shaped data, so this is a shape assertion.
    for (const r of recs) {
      expect(JSON.stringify(r)).not.toMatch(/bearer|secret-value|token/i);
    }
  });

  it("records errors and compaction, ignores chat/status events", async () => {
    const log = new AuditLogger("sess-3", { dir });
    const events: Event[] = [
      {
        type: "message",
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "hi" }],
      },
      { type: "status", status: "running" },
      { type: "error", message: "boom", recoverable: true },
      { type: "compaction", summary: "earlier" },
    ];
    for (const e of events) log.onEvent(e);
    await log.flushWrites();
    const recs = readRecords();
    expect(recs.map((r) => r.type).sort()).toEqual(["compaction", "error"]);
    expect(recs.find((r) => r.type === "error")?.message).toBe("boom");
  });

  it("truncates a very long input summary", async () => {
    const log = new AuditLogger("sess-4", { dir });
    log.onEvent({
      type: "tool_call",
      id: "t1",
      name: "bash",
      input: { command: "x".repeat(500) },
    });
    await log.flushWrites();
    const call = readRecords().find((r) => r.type === "tool_call");
    expect(call?.input?.length).toBeLessThanOrEqual(120);
    expect(call?.input?.endsWith("…")).toBe(true);
  });

  it("redacts a secret embedded in the primary-argument summary", async () => {
    const log = new AuditLogger("sess-5", { dir });
    const token = "sk-ant-abcdef0123456789abcdef0123";
    log.onEvent({
      type: "tool_call",
      id: "t1",
      name: "bash",
      input: { command: `curl -H "Authorization: Bearer ${token}"` },
    });
    await log.flushWrites();
    const raw = readdirSync(dir)
      .map((f) => readFileSync(join(dir, f), "utf-8"))
      .join("");
    expect(raw).not.toContain(token);
    expect(raw).toContain("REDACTED");
  });

  it("redacts a secret in an error message", async () => {
    const log = new AuditLogger("sess-6", { dir });
    const token = "sk-ant-abcdef0123456789abcdef0123";
    log.onEvent({
      type: "error",
      message: `auth failed with key ${token}`,
      recoverable: true,
    });
    await log.flushWrites();
    const raw = readdirSync(dir)
      .map((f) => readFileSync(join(dir, f), "utf-8"))
      .join("");
    expect(raw).not.toContain(token);
  });
});

describe("readAuditLog", () => {
  it("filters by session and honours the limit", async () => {
    const a = new AuditLogger("A", { dir });
    const b = new AuditLogger("B", { dir });
    a.onEvent({
      type: "tool_call",
      id: "1",
      name: "glob",
      input: { pattern: "**/*.ts" },
    });
    b.onEvent({
      type: "tool_call",
      id: "2",
      name: "grep",
      input: { pattern: "TODO" },
    });
    a.onEvent({
      type: "tool_call",
      id: "3",
      name: "ls",
      input: { path: "/x" },
    });
    await Promise.all([a.flushWrites(), b.flushWrites()]);

    const all = await readAuditLog({ dir });
    expect(all.length).toBe(3);
    const onlyA = await readAuditLog({ dir, sessionId: "A" });
    expect(onlyA.every((r) => r.sessionId === "A")).toBe(true);
    expect(onlyA.length).toBe(2);
    const limited = await readAuditLog({ dir, limit: 1 });
    expect(limited.length).toBe(1);
  });

  it("returns [] for a missing directory", async () => {
    expect(await readAuditLog({ dir: join(dir, "nope") })).toEqual([]);
  });

  it("tolerates a torn final line", async () => {
    const log = new AuditLogger("T", { dir });
    log.onEvent({ type: "error", message: "ok", recoverable: false });
    await log.flushWrites();
    const file = join(dir, readdirSync(dir)[0]!);
    const fs = await import("node:fs/promises");
    await fs.appendFile(file, '{"ts":"x","sessionId":"T","type":"err', "utf-8"); // truncated JSON
    const recs = await readAuditLog({ dir });
    expect(recs.length).toBe(1);
    expect(existsSync(file)).toBe(true);
  });
});
