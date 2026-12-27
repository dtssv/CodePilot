// Invariant assertion layer contract suite (I1-I7). Pins the loop invariants
// end-to-end: fabrication/mutation detection, designed-projection exemption,
// forged-user detection, attempt leak prevention, retry non-re-execution,
// and transcript ordering on a real run.

import { mkdtempSync, rmSync } from "node:fs";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { ConsistencyError, assertConsistency, assertNoAttemptLeak, assertNoForgedUserMessages } from "@codepilot/agentloop/consistency.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { compactTranscriptToProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import type { Event } from "../src/types.js";
import { transcriptViolations, unansweredAfterReconcile } from "./helpers/transcriptInvariants.js";

const userEv = (id: string, text: string): Event =>
  ({
    type: "message",
    id,
    role: "user",
    content: [{ type: "text", text }],
  }) as Event;

const assistantEv = (id: string, text: string): Event =>
  ({
    type: "message",
    id,
    role: "assistant",
    content: [{ type: "text", text }],
  }) as Event;

describe("I1 model-visible vs logged", () => {
  const events = [userEv("u1", "hello"), assistantEv("a1", "world")];
  const truthful: ProviderMessage[] = [
    { role: "user", content: [{ type: "text", text: "hello" }] },
    { role: "assistant", content: [{ type: "text", text: "world" }] },
  ];

  it("passes when the view matches the log exactly", () => {
    expect(() => assertConsistency(truthful, events, 8)).not.toThrow();
  });

  it("throws on fabricated text the log never contained", () => {
    const forged: ProviderMessage[] = [truthful[0]!, { role: "assistant", content: [{ type: "text", text: "invented" }] }];
    expect(() => assertConsistency(forged, events, 8)).toThrow(ConsistencyError);
  });

  it("throws on mutated tool_use input", () => {
    const withCall: Event[] = [
      userEv("u1", "go"),
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "bash",
            input: { command: "ls" },
          },
        ],
      } as Event,
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "bash",
        content: "ok",
      } as Event,
    ];
    const truthfulView = compactTranscriptToProviderMessages(withCall, "");
    expect(() => assertConsistency(truthfulView, withCall, 8)).not.toThrow();
    const mutated = truthfulView.map((m) => ({
      ...m,
      content: m.content.map((b) => (b.type === "tool_use" ? { ...b, input: { command: "rm -rf /" } } : b)),
    }));
    expect(() => assertConsistency(mutated, withCall, 8)).toThrow(ConsistencyError);
  });

  it("accepts designed elision (fewer blocks) and fold stubs", () => {
    const big: Event[] = [
      userEv("u1", "go"),
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }],
      } as Event,
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "bash",
        content: "x".repeat(5_000),
      } as Event,
    ];
    const truthfulView = compactTranscriptToProviderMessages(big, "");
    const foldedView = truthfulView.map((m) => ({
      ...m,
      content: m.content.map((b) =>
        b.type === "tool_result"
          ? {
              ...b,
              content: "[folded tool_result of bash (5000 chars) — summary",
            }
          : b,
      ),
    }));
    expect(foldedView.some((m) => m.content.some((b) => b.type === "tool_result"))).toBe(true);
    expect(() => assertConsistency(foldedView, big, 8)).not.toThrow();
  });

  it("rejects a tool_result body that is neither exact nor a fold stub", () => {
    const big: Event[] = [
      userEv("u1", "go"),
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }],
      } as Event,
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "bash",
        content: "real output",
      } as Event,
    ];
    const mutated = compactTranscriptToProviderMessages(big, "").map((m) => ({
      ...m,
      content: m.content.map((b) => (b.type === "tool_result" ? { ...b, content: "real outpu" } : b)),
    }));
    expect(mutated.some((m) => m.content.some((b) => b.type === "tool_result"))).toBe(true);
    expect(() => assertConsistency(mutated, big, 8)).toThrow(ConsistencyError);
  });
});

describe("I4 engine notices never forged as user messages", () => {
  it("passes on genuine user input", () => {
    expect(() => assertNoForgedUserMessages([userEv("u1", "please continue")])).not.toThrow();
  });

  it("throws when a runtime_context notice lands in the durable log as user", () => {
    const forged = [userEv("u1", "<runtime_context>\nsystem notice\n</runtime_context>")];
    expect(() => assertNoForgedUserMessages(forged)).toThrow(ConsistencyError);
  });
});

describe("I7 attempt events never reach the send view", () => {
  it("passes when reconstruction is attempt-invariant", () => {
    const events: Event[] = [
      userEv("u1", "go"),
      {
        type: "attempt",
        outcome: "retry",
        failureKind: "network",
      } as unknown as Event,
      assistantEv("a1", "done"),
    ];
    expect(() => assertNoAttemptLeak(events)).not.toThrow();
  });
});

class ScriptedProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  readonly calls: StreamChatOptions[] = [];
  responses: StreamEvent[][] = [];
  async *stream(opts: StreamChatOptions) {
    this.calls.push(opts);
    const script = this.responses.shift() ?? [{ kind: "done", finishReason: "stop" } as StreamEvent];
    for (const ev of script) {
      if ((ev as { kind: string }).kind === "__sleep") {
        await new Promise((r) => setTimeout(r, (ev as unknown as { ms: number }).ms));
        continue;
      }
      yield ev;
    }
  }
}

function makeDeps(cwd: string, provider: ChatProvider, counter: { n: number }): AgentDeps {
  const tools = new ToolRegistry();
  tools.register({
    name: "side_effect",
    description: "non-idempotent side effect that may start before the seal",
    inputSchema: z.object({ x: z.string() }),
    permission: "read" as const,
    async execute(_input: { x: string }) {
      counter.n += 1;
      return { content: `ran#${counter.n}` };
    },
  });
  return {
    provider,
    tools,
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: { provider: "anthropic" },
    cwd,
    maxTurns: 4,
  };
}

describe("I2/I3/I6 integration over a real run", () => {
  it("transcript ordering invariants hold and every call is answered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inv-"));
    const counter = { n: 0 };
    const provider = new ScriptedProvider();
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "side_effect",
            input: { x: "a" },
          },
        } as unknown as StreamEvent,
        { kind: "done", finishReason: "stop" } as StreamEvent,
      ],
      [{ kind: "text_delta", messageId: "m2", text: "done" }, { kind: "done", finishReason: "stop" } as StreamEvent],
    ];
    try {
      const r = await runAgent({ history: [], userText: "go" }, makeDeps(dir, provider, counter));
      expect(transcriptViolations(r.events)).toEqual([]);
      expect(unansweredAfterReconcile(r.events)).toEqual([]);
      expect(counter.n).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("I3: a failed stream after a started tool seals the real result and does not run it again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inv-retry-"));
    const counter = { n: 0 };
    const provider = new ScriptedProvider();
    provider.responses = [
      // Tool starts during the stream, then the connection dies.
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "side_effect",
            input: { x: "a" },
          },
        } as unknown as StreamEvent,
        { kind: "__sleep", ms: 50 } as unknown as StreamEvent,
        {
          kind: "error",
          message: "connection reset",
        } as unknown as StreamEvent,
      ],
      [{ kind: "text_delta", messageId: "m3", text: "done" }, { kind: "done", finishReason: "stop" } as StreamEvent],
    ];
    try {
      const r = await runAgent({ history: [], userText: "go" }, makeDeps(dir, provider, counter));
      expect(counter.n).toBe(1);
      expect(transcriptViolations(r.events)).toEqual([]);
      expect(unansweredAfterReconcile(r.events)).toEqual([]);
      const result = r.events.find((e) => e.type === "tool_result" && (e as { toolCallId?: string }).toolCallId === "t1") as { content?: string } | undefined;
      expect(result?.content).toContain("ran#1");
      expect(String(result?.content ?? "")).not.toContain("[dedup:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
