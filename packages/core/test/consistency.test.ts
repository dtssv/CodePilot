import { afterEach, describe, expect, it } from "vitest";
import { assertConsistency, ConsistencyError, consistencyAssertEnabled } from "@codepilot/agentloop/consistency.js";
import { buildProviderMessages, compactTranscriptToProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import type { Event } from "../src/types.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textEvent(id: string, role: "user" | "assistant", text: string): Event {
  return { type: "message", id, role, content: [{ type: "text", text }] };
}

function toolCallEvent(id: string, name: string, input: unknown): Event {
  return { type: "tool_call", id, name, input };
}

function toolResultEvent(toolCallId: string, name: string, content: string): Event {
  return { type: "tool_result", toolCallId, name, content };
}

/** Provider messages exactly as the agent loop builds them, minus folding. */
function exactProviderMessages(events: Event[]): ProviderMessage[] {
  return compactTranscriptToProviderMessages(events, "");
}

afterEach(() => {
  delete process.env.CODEPILOT_ASSERT_CONSISTENCY;
});

// ---------------------------------------------------------------------------
// consistencyAssertEnabled
// ---------------------------------------------------------------------------

describe("consistencyAssertEnabled", () => {
  it("returns true when CODEPILOT_ASSERT_CONSISTENCY is '1'", () => {
    process.env.CODEPILOT_ASSERT_CONSISTENCY = "1";
    expect(consistencyAssertEnabled()).toBe(true);
  });

  it("returns true when CODEPILOT_ASSERT_CONSISTENCY is 'true'", () => {
    process.env.CODEPILOT_ASSERT_CONSISTENCY = "true";
    expect(consistencyAssertEnabled()).toBe(true);
  });

  it("returns false when the env var is unset", () => {
    delete process.env.CODEPILOT_ASSERT_CONSISTENCY;
    expect(consistencyAssertEnabled()).toBe(false);
  });

  it("returns false for other values", () => {
    for (const v of ["0", "false", "yes", "TRUE", "2", ""]) {
      process.env.CODEPILOT_ASSERT_CONSISTENCY = v;
      expect(consistencyAssertEnabled()).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// assertConsistency
// ---------------------------------------------------------------------------

describe("assertConsistency", () => {
  it("passes when provider messages match events exactly", () => {
    const events: Event[] = [
      textEvent("m1", "user", "hello"),
      textEvent("a1", "assistant", "let me check"),
      toolCallEvent("tc1", "bash", { command: "ls" }),
      toolResultEvent("tc1", "bash", "file1.ts\nfile2.ts"),
      textEvent("a2", "assistant", "done"),
    ];
    const providerMessages = exactProviderMessages(events);
    expect(() => assertConsistency(providerMessages, events)).not.toThrow();
  });

  it("throws ConsistencyError on role mismatch", () => {
    const events: Event[] = [textEvent("m1", "user", "hi"), textEvent("a1", "assistant", "ok")];
    const providerMessages = exactProviderMessages(events);
    // Corrupt the role of the last message.
    providerMessages[providerMessages.length - 1] = {
      role: "user",
      content: providerMessages[providerMessages.length - 1]!.content,
    };
    let err: unknown;
    try {
      assertConsistency(providerMessages, events);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConsistencyError);
    expect((err as ConsistencyError).message).toMatch(/Role mismatch/);
    expect((err as ConsistencyError).details.expected).toBe("assistant");
    expect((err as ConsistencyError).details.actual).toBe("user");
  });

  it("throws on block count mismatch", () => {
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [
          { type: "text", text: "thinking" },
          {
            type: "tool_use",
            id: "tc1",
            name: "bash",
            input: { command: "ls" },
          },
        ],
      },
      toolResultEvent("tc1", "bash", "out"),
    ];
    const providerMessages = exactProviderMessages(events);
    // Remove a block from the assistant message (2 blocks -> 1).
    const assistantIdx = providerMessages.findIndex((m) => m.role === "assistant" && m.content.length > 1);
    providerMessages[assistantIdx] = {
      role: "assistant",
      content: providerMessages[assistantIdx]!.content.slice(0, 1),
    };
    let err: unknown;
    try {
      assertConsistency(providerMessages, events);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConsistencyError);
    expect((err as ConsistencyError).message).toMatch(/Block count mismatch/);
    expect((err as ConsistencyError).details.expected).toBe(2);
    expect((err as ConsistencyError).details.actual).toBe(1);
  });

  it("throws on text content mismatch", () => {
    const events: Event[] = [textEvent("m1", "user", "hi"), textEvent("a1", "assistant", "hello world")];
    const providerMessages = exactProviderMessages(events);
    providerMessages[providerMessages.length - 1] = {
      role: "assistant",
      content: [{ type: "text", text: "tampered text" }],
    };
    let err: unknown;
    try {
      assertConsistency(providerMessages, events);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConsistencyError);
    expect((err as ConsistencyError).message).toMatch(/Text mismatch/);
    expect((err as ConsistencyError).details.expected).toBe("hello world");
    expect((err as ConsistencyError).details.actual).toBe("tampered text");
  });

  it("throws on tool_use id/name mismatch", () => {
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      textEvent("a1", "assistant", "calling tool"),
      toolCallEvent("tc1", "bash", { command: "ls" }),
      toolResultEvent("tc1", "bash", "out"),
    ];
    const providerMessages = exactProviderMessages(events);
    // Find the tool_use block and corrupt its name.
    const assistant = providerMessages.find((m) => m.role === "assistant" && m.content.some((b) => b.type === "tool_use"))!;
    assistant.content = assistant.content.map((b) => (b.type === "tool_use" ? { ...b, name: "read_file" } : b));
    let err: unknown;
    try {
      assertConsistency(providerMessages, events);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConsistencyError);
    expect((err as ConsistencyError).message).toMatch(/Tool-use id\/name mismatch/);
    expect((err as ConsistencyError).details.expected).toBe("bash(tc1)");
    expect((err as ConsistencyError).details.actual).toBe("read_file(tc1)");
  });

  it("throws on tool_use input mismatch", () => {
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      textEvent("a1", "assistant", "calling tool"),
      toolCallEvent("tc1", "bash", { command: "ls" }),
      toolResultEvent("tc1", "bash", "out"),
    ];
    const providerMessages = exactProviderMessages(events);
    const assistant = providerMessages.find((m) => m.role === "assistant" && m.content.some((b) => b.type === "tool_use"))!;
    assistant.content = assistant.content.map((b) => (b.type === "tool_use" ? { ...b, input: { command: "rm -rf /" } } : b));
    let err: unknown;
    try {
      assertConsistency(providerMessages, events);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConsistencyError);
    expect((err as ConsistencyError).message).toMatch(/Tool-use input mismatch/);
    expect((err as ConsistencyError).details.expected).toBe(JSON.stringify({ command: "ls" }));
    expect((err as ConsistencyError).details.actual).toBe(JSON.stringify({ command: "rm -rf /" }));
  });

  it("throws on tool_result content mismatch", () => {
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      textEvent("a1", "assistant", "calling tool"),
      toolCallEvent("tc1", "bash", { command: "ls" }),
      toolResultEvent("tc1", "bash", "original output"),
    ];
    const providerMessages = exactProviderMessages(events);
    const toolResultMsg = providerMessages.find((m) => m.content.some((b) => b.type === "tool_result"))!;
    toolResultMsg.content = toolResultMsg.content.map((b) => (b.type === "tool_result" ? { ...b, content: "tampered output" } : b));
    let err: unknown;
    try {
      assertConsistency(providerMessages, events);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConsistencyError);
    expect((err as ConsistencyError).message).toMatch(/Tool-result content mismatch/);
    expect((err as ConsistencyError).details.expected).toBe("original output");
    expect((err as ConsistencyError).details.actual).toBe("tampered output");
  });

  it("allows a tool_result inside the tail to be a fold stub (budget-pressure compaction)", () => {
    // Under budget pressure the real build folds results that this fixed-window
    // ground-truth rebuild keeps whole — even ones inside the checked tail. A
    // recognised fold stub on the provider side is a legitimate transform, not
    // corruption, so it must NOT throw.
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      textEvent("a1", "assistant", "calling tool"),
      toolCallEvent("tc1", "bash", { command: "ls" }),
      toolResultEvent("tc1", "bash", "a very long original output that got folded"),
    ];
    const providerMessages = exactProviderMessages(events);
    const toolResultMsg = providerMessages.find((m) => m.content.some((b) => b.type === "tool_result"))!;
    toolResultMsg.content = toolResultMsg.content.map((b) =>
      b.type === "tool_result"
        ? {
            ...b,
            content: "[folded tool_result of bash (44 chars) — already seen]",
          }
        : b,
    );
    expect(() => assertConsistency(providerMessages, events)).not.toThrow();
  });

  it("allows a tool_result inside the tail to be hard-trim truncated", () => {
    const full = "x".repeat(2000);
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      textEvent("a1", "assistant", "calling tool"),
      toolCallEvent("tc1", "bash", { command: "ls" }),
      toolResultEvent("tc1", "bash", full),
    ];
    const providerMessages = exactProviderMessages(events);
    const toolResultMsg = providerMessages.find((m) => m.content.some((b) => b.type === "tool_result"))!;
    toolResultMsg.content = toolResultMsg.content.map((b) =>
      b.type === "tool_result"
        ? {
            ...b,
            content: `${full.slice(0, 200)}\n… [truncated to fit context window.]\n${full.slice(-50)}`,
          }
        : b,
    );
    expect(() => assertConsistency(providerMessages, events)).not.toThrow();
  });

  it("still throws when a tail tool_result is corrupted (not a fold stub)", () => {
    // A different-but-NOT-compacted content is genuine corruption: the model
    // saw something other than what we logged. This must still throw.
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      textEvent("a1", "assistant", "calling tool"),
      toolCallEvent("tc1", "bash", { command: "ls" }),
      toolResultEvent("tc1", "bash", "original output"),
    ];
    const providerMessages = exactProviderMessages(events);
    const toolResultMsg = providerMessages.find((m) => m.content.some((b) => b.type === "tool_result"))!;
    toolResultMsg.content = toolResultMsg.content.map((b) => (b.type === "tool_result" ? { ...b, content: "a totally different output" } : b));
    expect(() => assertConsistency(providerMessages, events)).toThrow(ConsistencyError);
  });

  it("does not treat a truncation-marker rewrite that is LONGER than the original as a legitimate trim", () => {
    // Guard against a false "trim" where the provider content carries the
    // truncation notice but is actually longer than the ground truth — that's
    // a rewrite, not a truncation, and must still be caught.
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      textEvent("a1", "assistant", "calling tool"),
      toolCallEvent("tc1", "bash", { command: "ls" }),
      toolResultEvent("tc1", "bash", "short"),
    ];
    const providerMessages = exactProviderMessages(events);
    const toolResultMsg = providerMessages.find((m) => m.content.some((b) => b.type === "tool_result"))!;
    toolResultMsg.content = toolResultMsg.content.map((b) =>
      b.type === "tool_result"
        ? {
            ...b,
            content: "much longer content … [truncated to fit context window.] with extra appended text",
          }
        : b,
    );
    expect(() => assertConsistency(providerMessages, events)).toThrow(ConsistencyError);
  });

  it("allows folded head to differ (only checks tail)", () => {
    // Build a long transcript so the head is outside the checked tail window.
    const events: Event[] = [];
    for (let i = 0; i < 12; i++) {
      events.push(textEvent(`m${i}`, "user", `prompt ${i}`));
      events.push(textEvent(`a${i}`, "assistant", `answer ${i}`));
      events.push(toolCallEvent(`tc${i}`, "bash", { command: `ls ${i}` }));
      events.push(toolResultEvent(`tc${i}`, "bash", `output ${i}`));
    }
    const providerMessages = exactProviderMessages(events);
    // Simulate micro-compaction: fold the oldest tool_result into a stub.
    // This is outside the tail window and must NOT trigger an error.
    const firstToolResult = providerMessages.find((m) => m.content.some((b) => b.type === "tool_result"))!;
    firstToolResult.content = firstToolResult.content.map((b) => (b.type === "tool_result" ? { ...b, content: "[folded]" } : b));
    expect(() => assertConsistency(providerMessages, events)).not.toThrow();

    // Sanity: corrupting the TAIL should still throw.
    const tail = providerMessages[providerMessages.length - 1]!;
    tail.content = [{ type: "text", text: "tampered tail" }];
    expect(() => assertConsistency(providerMessages, events)).toThrow(ConsistencyError);
  });

  it("matches the provider view after replay-policy filtering when given build options", () => {
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [
          { type: "reasoning", text: "old thought" },
          { type: "text", text: "hello" },
        ],
      },
      textEvent("m2", "user", "again"),
    ];
    const view = buildProviderMessages(events, [], "", undefined, { reasoningReplay: "current-turn" });
    expect(() => assertConsistency(view, events, 8, { reasoningReplay: "current-turn" })).not.toThrow();
    // Without the matching view options the raw log keeps the reasoning block.
    expect(() => assertConsistency(view, events, 8)).toThrow(ConsistencyError);
  });

  it("matches the provider view after foreign-provenance reasoning is stripped", () => {
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      {
        type: "message",
        id: "a1",
        role: "assistant",
        model: "old-model",
        content: [
          { type: "reasoning", text: "old thought" },
          { type: "text", text: "hello" },
        ],
      },
      textEvent("m2", "user", "again"),
    ];
    const view = buildProviderMessages(events, [], "", undefined, { model: "new-model" });
    expect(() => assertConsistency(view, events, 8, { model: "new-model" })).not.toThrow();
    expect(() => assertConsistency(view, events, 8)).toThrow(ConsistencyError);
  });

  it("still detects tampering when build options are supplied", () => {
    const events: Event[] = [
      textEvent("m1", "user", "hi"),
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [
          { type: "reasoning", text: "old thought" },
          { type: "text", text: "hello" },
        ],
      },
      textEvent("m2", "user", "again"),
    ];
    const view = buildProviderMessages(events, [], "", undefined, { reasoningReplay: "current-turn" });
    const last = view[view.length - 1]!;
    last.content = [{ type: "text", text: "tampered" }];
    expect(() => assertConsistency(view, events, 8, { reasoningReplay: "current-turn" })).toThrow(ConsistencyError);
  });
});

// ---------------------------------------------------------------------------
// ConsistencyError
// ---------------------------------------------------------------------------

describe("ConsistencyError", () => {
  it("has correct name, message, and details", () => {
    const details = { expected: "a", actual: "b", context: "tail[0]" };
    const err = new ConsistencyError("something diverged", details);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ConsistencyError");
    expect(err.message).toBe("something diverged");
    expect(err.details).toEqual(details);
    expect(err.details.context).toBe("tail[0]");
  });
});
