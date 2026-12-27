// Crash → seal → Continue (resumeInterrupted) without a new user bubble.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@codepilot/session/session.js";
import { interruptedClaimResumeNote, summarizeInterruptedToolCheckpoint } from "@codepilot/session/sessionClaims.js";
import { sessionPath, SESSIONS_DIR } from "@codepilot/session/sessionUtils.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";

const silentProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock",
  smallModel: "mock",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "text_delta", text: "continued after interrupt" };
    yield { kind: "done", finishReason: "stop" };
  },
};

function seedSession(id: string, events: Event[]): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(sessionPath(id), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
}

function cleanup(id: string): void {
  for (const suffix of ["jsonl", "title", "cwd", "state", "history.md"]) {
    const p = join(SESSIONS_DIR, `${id}.${suffix}`);
    if (existsSync(p)) rmSync(p, { force: true });
  }
}

describe("Session.resumeInterrupted", () => {
  let dir: string;
  let session: Session;
  const ids: string[] = [];

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const id of ids) cleanup(id);
    ids.length = 0;
  });

  it("exposes claim phase/lastSeq after sealing a sampling-phase crash", async () => {
    dir = mkdtempSync(join(tmpdir(), "resume-int-"));
    const id = `resume_int_${Date.now()}_a`;
    ids.push(id);
    seedSession(id, [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "do the thing" }],
      },
      {
        type: "status",
        status: "running",
        claim: {
          executionId: "exec_test",
          turn: 1,
          model: "mock",
          fingerprint: "fp1",
          startedAt: Date.now() - 1000,
          lastSeq: 1,
          phase: "sampling",
        },
      },
    ]);
    session = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        stopVerify: "off",
      },
      model: "mock-model",
      provider: silentProvider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    const recovery = session.lifecycle.getInterruptedRecovery();
    expect(recovery?.claim?.executionId).toBe("exec_test");
    expect(recovery?.claim?.phase).toBe("sampling");
    expect(recovery?.claim?.lastSeq).toBe(1);
    expect(session.lifecycle.canResumeInterrupted()).toBe(true);

    const result = await session.lifecycle.resumeInterrupted();
    expect(result).toBe("started");
    // Second Continue has nothing left.
    expect(session.lifecycle.canResumeInterrupted()).toBe(false);
    expect(await session.lifecycle.resumeInterrupted()).toBe("noop");
  });

  it("seals started read tools with replay-safe copy", async () => {
    dir = mkdtempSync(join(tmpdir(), "resume-safe-"));
    const id = `resume_int_${Date.now()}_b`;
    ids.push(id);
    seedSession(id, [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "read it" }],
      },
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "c1",
            name: "read_file",
            input: { path: "a.ts" },
          },
        ],
      },
      {
        type: "tool_call",
        id: "c1",
        name: "read_file",
        input: { path: "a.ts" },
      },
      { type: "tool_started", toolCallId: "c1", name: "read_file" },
      {
        type: "status",
        status: "running",
        claim: {
          executionId: "exec_r",
          turn: 1,
          model: "mock",
          fingerprint: "fp2",
          startedAt: Date.now() - 500,
          phase: "tools",
          lastSeq: 4,
        },
      },
    ]);
    session = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        stopVerify: "off",
      },
      model: "mock-model",
      provider: silentProvider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    const events = session.history.getEvents();
    const sealed = events.find((e) => e.type === "tool_result" && e.toolCallId === "c1");
    expect(sealed && sealed.type === "tool_result" && sealed.isError).toBe(true);
    expect(sealed && sealed.type === "tool_result" && sealed.content).toMatch(/replay-safe/i);
  });

  it("classifies interrupted tool calls via structured replay policy instead of copy substring", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "go" }],
      },
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "c1",
            name: "read_file",
            input: { path: "a.ts" },
          },
          {
            type: "tool_use",
            id: "c2",
            name: "bash",
            input: { command: "rm -rf tmp" },
          },
        ],
      },
      {
        type: "tool_result",
        toolCallId: "c1",
        name: "read_file",
        content: "[interrupted by crash]",
        isError: true,
      },
      {
        type: "tool_result",
        toolCallId: "c2",
        name: "bash",
        content: "[interrupted by crash]",
        isError: true,
      },
    ];
    const summary = summarizeInterruptedToolCheckpoint(events, (name) => (name === "read_file" ? "safe" : "verify"));
    expect(summary.replaySafe.map((c) => c.id)).toEqual(["c1"]);
    expect(summary.needsVerify.map((c) => c.id)).toEqual(["c2"]);
  });

  it("classifies nested canonical invocations for interrupted-run resume context", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "go" }],
      },
      {
        type: "tool_invocation",
        invocationId: "n_done",
        parentToolCallId: "outer",
        name: "write_file",
        phase: "started",
      },
      {
        type: "tool_invocation",
        invocationId: "n_done",
        parentToolCallId: "outer",
        name: "write_file",
        phase: "finished",
        ok: true,
      },
      {
        type: "tool_invocation",
        invocationId: "n_read",
        parentToolCallId: "outer",
        name: "read_file",
        phase: "started",
      },
      {
        type: "tool_invocation",
        invocationId: "n_read",
        parentToolCallId: "outer",
        name: "read_file",
        phase: "finished",
        ok: false,
        error: { code: "interrupted", retryable: true, origin: "runtime" },
      },
      {
        type: "tool_invocation",
        invocationId: "n_write",
        parentToolCallId: "outer",
        name: "write_file",
        phase: "started",
      },
      {
        type: "tool_invocation",
        invocationId: "n_write",
        parentToolCallId: "outer",
        name: "write_file",
        phase: "finished",
        ok: false,
        error: { code: "outcome_unknown", retryable: false, origin: "runtime" },
      },
    ];
    const summary = summarizeInterruptedToolCheckpoint(events, (name) => (name === "read_file" ? "safe" : "verify"));
    expect(summary.nestedCompleted.map((c) => c.id)).toEqual(["n_done"]);
    expect(summary.nestedReplaySafe.map((c) => c.id)).toEqual(["n_read"]);
    expect(summary.nestedNeedsVerify.map((c) => c.id)).toEqual(["n_write"]);

    const note = interruptedClaimResumeNote(undefined, summary);
    expect(note).toContain("Completed nested invocations");
    expect(note).toContain("write_file[n_done←outer]");
    expect(note).toContain("read_file[n_read←outer]");
    expect(note).toContain("write_file[n_write←outer]");
  });
});
