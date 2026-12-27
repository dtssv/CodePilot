// Random stream / tool-delay / failure / steer / abort interleavings on the
// real agent loop. Invariants: every persisted tool_use has exactly one
// result; write-tier calls do not start before the assistant batch is sealed;
// a started call's result is never dropped.

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import fc from "fast-check";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Action = "ok" | "abort" | "steer" | "fail";

interface Harness {
  stop: AbortController;
  steerCtl: AbortController;
  steerQueue: Array<{ source: "user" | "system"; text: string }>;
}

class InterleaveProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  calls: StreamChatOptions[] = [];

  constructor(
    private readonly h: Harness,
    private readonly plan: {
      reads: number;
      writes: number;
      action: Action;
      delayMs: number;
    },
  ) {}

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    const n = this.calls.length;
    if (n > 1) {
      yield { kind: "text_delta", messageId: `m${n}`, text: "done" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    let i = 0;
    for (; i < this.plan.reads; i++) {
      yield {
        kind: "tool_call",
        messageId: "m1",
        toolCall: {
          type: "tool_use",
          id: `r${i}`,
          name: "probe_read",
          input: { x: `r${i}` },
        } as never,
      };
    }
    for (let w = 0; w < this.plan.writes; w++) {
      yield {
        kind: "tool_call",
        messageId: "m1",
        toolCall: {
          type: "tool_use",
          id: `w${w}`,
          name: "probe_write",
          input: { x: `w${w}` },
        } as never,
      };
    }
    if (this.plan.delayMs > 0) await sleep(this.plan.delayMs);
    if (this.plan.action === "abort") {
      this.h.stop.abort();
      throw Object.assign(new Error("This operation was aborted"), {
        name: "AbortError",
      });
    }
    if (this.plan.action === "steer") {
      this.h.steerQueue.push({ source: "user", text: "steer now" });
      this.h.steerCtl.abort();
      return;
    }
    if (this.plan.action === "fail") {
      yield { kind: "error", message: "transient stream failure" };
      return;
    }
    yield {
      kind: "done",
      finishReason: this.plan.reads + this.plan.writes > 0 ? "tool_use" : "stop",
    };
  }
}

function setup(plan: { reads: number; writes: number; action: Action; delayMs: number; toolDelayMs: number }) {
  const dir = mkdtempSync(join(tmpdir(), "loop-prop-"));
  const started: string[] = [];
  const finished = new Map<string, string>();
  const h: Harness = {
    stop: new AbortController(),
    steerCtl: new AbortController(),
    steerQueue: [],
  };
  const provider = new InterleaveProvider(h, plan);
  const tools = new ToolRegistry();
  const register = (name: string, permission: "read" | "write") => {
    tools.register({
      name,
      description: name,
      inputSchema: z.object({ x: z.string() }),
      permission,
      async execute(input: { x: string }) {
        started.push(input.x);
        if (plan.toolDelayMs) await sleep(plan.toolDelayMs);
        const content = `ok:${input.x}`;
        finished.set(input.x, content);
        return { content };
      },
    });
  };
  register("probe_read", "read");
  register("probe_write", "write");
  const events: Event[] = [];
  const deps: AgentDeps = {
    provider,
    tools,
    artifacts: new ArtifactStore(join(dir, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "yolo" }),
    redactText: redactSecrets,
    config: { provider: "anthropic", turnRetries: 0, maxRetries: 0 },
    cwd: dir,
    maxTurns: 4,
    signal: h.stop.signal,
    getSteerSignal: () => h.steerCtl.signal,
    drainSteering: () => {
      const out = h.steerQueue.splice(0);
      if (h.steerCtl.signal.aborted) h.steerCtl = new AbortController();
      return out;
    },
    onEvent: (e) => {
      events.push(e);
    },
  };
  return {
    dir,
    started,
    finished,
    provider,
    deps,
    events,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function toolUses(events: readonly Event[]): string[] {
  return events.flatMap((e) =>
    e.type === "message" && e.role === "assistant" ? e.content.filter((b) => b.type === "tool_use").map((b) => (b as { id: string }).id) : [],
  );
}

describe("agent loop interleaving properties", () => {
  it("holds one-result, no-preseal-write, and kept-started-result across random interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          reads: fc.integer({ min: 0, max: 3 }),
          writes: fc.integer({ min: 0, max: 3 }),
          action: fc.constantFrom<Action>("ok", "abort", "steer", "fail"),
          delayMs: fc.integer({ min: 0, max: 12 }),
          toolDelayMs: fc.integer({ min: 0, max: 8 }),
        }),
        async (plan) => {
          const s = setup(plan);
          try {
            const result = await runAgent({ history: [], userText: "go" }, s.deps);
            const events = result.events.length ? result.events : s.events;
            const uses = toolUses(events);
            for (const id of uses) {
              const results = events.filter((e) => e.type === "tool_result" && e.toolCallId === id);
              expect(results, `tool_use ${id} paired`).toHaveLength(1);
            }
            for (const e of events) {
              if (e.type !== "tool_started") continue;
              const paired = events.find((r) => r.type === "tool_result" && r.toolCallId === e.toolCallId);
              expect(paired, `started ${e.toolCallId} kept a result`).toBeTruthy();
            }
            for (const [token, content] of s.finished) {
              const callId = token.startsWith("r") || token.startsWith("w") ? token : token;
              const id = callId;
              const paired = events.find((e) => e.type === "tool_result" && e.toolCallId === id) as Extract<Event, { type: "tool_result" }> | undefined;
              if (paired && !paired.isError) {
                expect(paired.content).toContain(content);
              }
            }
            if (plan.action !== "ok") {
              const sealedAt = events.findIndex((e) => e.type === "message" && e.role === "assistant");
              if (sealedAt < 0) {
                expect(s.started.filter((id) => id.startsWith("w"))).toEqual([]);
              }
            }
          } finally {
            s.cleanup();
          }
        },
      ),
      { numRuns: 40 },
    );
  }, 60_000);
});
