// User-stop and mid-stream-steer paths follow the same retryGate seal semantics
// as the failed-stream path (a call that started
// keeps its real result, unstarted calls get a not-started stub, every
// persisted tool_use is paired), and a transient failure that was sealed backs
// off before the follow-up request, with back-to-back seals bounded.
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pseudo-steps: sleep, user stop (abort), mid-stream steer. */
type Step = StreamEvent | { kind: "__sleep"; ms: number } | { kind: "__abort" } | { kind: "__steer"; text: string };

interface Harness {
  stop: AbortController;
  steerCtl: AbortController;
  steerQueue: Array<{ source: "user" | "system"; text: string }>;
}

class ScriptedProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  responses: Step[][] = [];
  calls: StreamChatOptions[] = [];
  callAt: number[] = [];
  private idx = 0;
  constructor(private readonly h: Harness) {}
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    this.callAt.push(Date.now());
    const i = this.idx++;
    const plan = this.responses[i] ?? this.responses[this.responses.length - 1] ?? [];
    for (const ev of plan) {
      if (ev.kind === "__sleep") {
        await sleep(ev.ms);
        continue;
      }
      if (ev.kind === "__abort") {
        this.h.stop.abort();
        throw Object.assign(new Error("This operation was aborted"), {
          name: "AbortError",
        });
      }
      if (ev.kind === "__steer") {
        this.h.steerQueue.push({ source: "user", text: ev.text });
        this.h.steerCtl.abort();
        return; // a well-behaved stream stops yielding on the steer abort
      }
      yield ev as StreamEvent;
    }
  }
}

function setup(opts: { toolDelayMs?: number; toolHang?: boolean; turnRetries?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "m2-int-"));
  const counter = { n: 0 };
  const log: string[] = [];
  const aux: Event[] = [];
  const h: Harness = {
    stop: new AbortController(),
    steerCtl: new AbortController(),
    steerQueue: [],
  };
  const provider = new ScriptedProvider(h);
  const tools = new ToolRegistry();
  tools.register({
    name: "append_log",
    description: "mock non-idempotent side-effect tool",
    inputSchema: z.object({ x: z.string() }),
    permission: "read" as const, // 读系保早启路径覆盖；写工具现已永不早启
    async execute(input: { x: string }) {
      if (opts.toolHang) await new Promise(() => {}); // ignores abort on purpose
      if (opts.toolDelayMs) await sleep(opts.toolDelayMs); // ignores abort on purpose
      counter.n += 1;
      log.push(input.x);
      return { content: `appended:${input.x}#${counter.n}` };
    },
  });
  tools.register({
    name: "append_log_write",
    description: "mock write-permission tool (never starts before the batch is sealed)",
    inputSchema: z.object({ x: z.string() }),
    permission: "write" as const,
    async execute(input: { x: string }) {
      if (opts.toolHang) await new Promise(() => {}); // ignores abort on purpose
      if (opts.toolDelayMs) await sleep(opts.toolDelayMs);
      counter.n += 1;
      log.push(input.x);
      return { content: `appended:${input.x}#${counter.n}` };
    },
  });
  const deps: AgentDeps = {
    provider,
    tools,
    artifacts: new ArtifactStore(join(dir, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: {
      provider: "anthropic",
      ...(opts.turnRetries !== undefined ? { turnRetries: opts.turnRetries } : {}),
    },
    cwd: dir,
    maxTurns: 6,
    signal: h.stop.signal,
    getSteerSignal: () => h.steerCtl.signal,
    drainSteering: () => {
      const out = h.steerQueue.splice(0);
      if (h.steerCtl.signal.aborted) h.steerCtl = new AbortController();
      return out;
    },
    onEvent: (e) => {
      aux.push(e);
    },
  };
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, counter, log, aux, h, provider, deps, cleanup };
}

const call = (messageId: string, id: string, input: unknown, name = "append_log"): StreamEvent => ({
  kind: "tool_call",
  messageId,
  toolCall: { type: "tool_use", id, name, input } as never,
});

const resultOf = (events: readonly Event[], id: string) =>
  events.find((e) => e.type === "tool_result" && e.toolCallId === id) as Extract<Event, { type: "tool_result" }> | undefined;

/** Every tool_use persisted in an assistant message has exactly one tool_result. */
function expectPaired(events: readonly Event[]): void {
  const uses = events.flatMap((e) =>
    e.type === "message" && e.role === "assistant" ? e.content.filter((b) => b.type === "tool_use").map((b) => (b as { id: string }).id) : [],
  );
  for (const id of uses) {
    const n = events.filter((e) => e.type === "tool_result" && e.toolCallId === id).length;
    expect(n, `tool_use ${id} paired`).toBe(1);
  }
  for (const e of events) {
    if (e.type === "tool_started") expect(resultOf(events, e.toolCallId)).toBeDefined();
  }
}

describe("M2 user stop mid-stream seals the batch instead of dropping it", () => {
  it("finished call keeps its real result; unstarted call is a not-started stub", async () => {
    const s = setup();
    s.provider.responses = [
      [
        call("m1", "t1", { x: "A" }), // read: early-starts and settles
        { kind: "__sleep", ms: 80 },
        call("m1", "t2", { x: "B" }, "append_log_write"), // write: never starts pre-seal
        { kind: "__abort" },
      ],
    ];
    try {
      const r = await runAgent({ history: [], userText: "go" }, s.deps);
      expect(resultOf(r.events, "t1")?.content).toContain("appended:A#1");
      expect(resultOf(r.events, "t1")?.isError).toBeFalsy();
      const t2 = resultOf(r.events, "t2");
      expect(t2?.isError).toBe(true);
      expect(t2?.content).toMatch(/user stopped the turn before this tool started/);
      expect(t2?.error?.code).toBe("cancelled");
      const audit = r.events.filter((e) => e.type === "tool_invocation" && e.invocationId === "t2");
      expect(audit.map((e) => (e.type === "tool_invocation" ? e.phase : ""))).toEqual(["finished"]);
      expect(audit[0]).toMatchObject({
        ok: false,
        error: { code: "cancelled", retryable: true, origin: "user" },
      });
      expect(s.counter.n).toBe(1);
      expect(s.provider.calls.length).toBe(1);
      expectPaired(r.events);
      // Results are written before the run goes idle.
      const idleIdx = r.events.findIndex((e) => e.type === "status" && e.status === "idle");
      const t1Idx = r.events.findIndex((e) => e.type === "tool_result" && e.toolCallId === "t1");
      expect(t1Idx).toBeGreaterThanOrEqual(0);
      expect(t1Idx).toBeLessThan(idleIdx);
    } finally {
      s.cleanup();
    }
  }, 15_000);

  it("call still running at the stop is reported as outcome UNKNOWN, never as not-started", async () => {
    const s = setup({ toolDelayMs: 150 });
    s.provider.responses = [[call("m1", "t1", { x: "SLOW" }), { kind: "__sleep", ms: 20 }, { kind: "__abort" }]];
    try {
      const r = await runAgent({ history: [], userText: "go" }, s.deps);
      const t1 = resultOf(r.events, "t1");
      expect(t1?.isError).toBe(true);
      expect(t1?.content).toMatch(/outcome is UNKNOWN/);
      expect(t1?.content ?? "").not.toMatch(/before this tool started/);
      expect(t1?.error).toEqual({
        code: "outcome_unknown",
        retryable: false,
        origin: "user",
      });
      expect(s.counter.n).toBe(1);
      expectPaired(r.events);
    } finally {
      s.cleanup();
    }
  }, 15_000);

  it("stop seals a tool that never answers abort after a bounded drain", async () => {
    const s = setup({ toolHang: true });
    s.provider.responses = [[call("m1", "t1", { x: "HANG" }), { kind: "__sleep", ms: 20 }, { kind: "__abort" }]];
    try {
      const started = Date.now();
      const r = await runAgent({ history: [], userText: "go" }, s.deps);
      expect(Date.now() - started).toBeLessThan(5_000);
      const t1 = resultOf(r.events, "t1");
      expect(t1?.isError).toBe(true);
      expect(t1?.content).toMatch(/outcome is UNKNOWN/);
      expect(t1?.error).toEqual({
        code: "outcome_unknown",
        retryable: false,
        origin: "user",
      });
      expect(s.counter.n).toBe(0);
      expectPaired(r.events);
    } finally {
      s.cleanup();
    }
  }, 10_000);

  it("nothing started: every streamed call is still paired with a not-started stub", async () => {
    const s = setup();
    s.provider.responses = [[call("m1", "t1", { __raw: '{"x": "unfinished' }), { kind: "__abort" }]];
    try {
      const r = await runAgent({ history: [], userText: "go" }, s.deps);
      expect(resultOf(r.events, "t1")?.content).toMatch(/before this tool started/);
      expect(s.counter.n).toBe(0);
      expectPaired(r.events);
    } finally {
      s.cleanup();
    }
  }, 15_000);
});

describe("M2 mid-stream steer keeps started results", () => {
  it("started call's real result and a steer stub reach the next request before the steer", async () => {
    const s = setup();
    s.provider.responses = [
      [
        call("m1", "t1", { x: "A" }), // read: early-starts and settles
        { kind: "__sleep", ms: 80 },
        call("m1", "t2", { x: "B" }, "append_log_write"), // write: never starts pre-seal
        { kind: "__steer", text: "use C instead" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "ok" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    try {
      const r = await runAgent({ history: [], userText: "go" }, s.deps);
      expect(resultOf(r.events, "t1")?.content).toContain("appended:A#1");
      expect(resultOf(r.events, "t2")?.content).toMatch(/user message was injected before this tool started/);
      expect(resultOf(r.events, "t2")?.error?.code).toBe("superseded");
      const audit = r.events.filter((e) => e.type === "tool_invocation" && e.invocationId === "t2");
      expect(audit.map((e) => (e.type === "tool_invocation" ? e.phase : ""))).toEqual(["finished"]);
      expect(audit[0]).toMatchObject({
        ok: false,
        error: { code: "superseded", retryable: true, origin: "user" },
      });
      expect(s.counter.n).toBe(1);
      expect(s.log).toEqual(["A"]);
      expect(s.provider.calls.length).toBe(2);
      const next = JSON.stringify(s.provider.calls[1]!.messages);
      expect(next).toContain("appended:A#1");
      expect(next.indexOf("appended:A#1")).toBeLessThan(next.indexOf("use C instead"));
      expectPaired(r.events);
    } finally {
      s.cleanup();
    }
  }, 15_000);
});

describe("M2 sealed transient failure backs off, bounded", () => {
  const failing: Step[] = [call("m1", "t1", { x: "A" }), { kind: "__sleep", ms: 80 }, { kind: "error", message: "socket hang up (ECONNRESET)" } as StreamEvent];

  it("waits the regenerate schedule (1500ms) before the follow-up request", async () => {
    const s = setup();
    s.provider.responses = [
      failing,
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    try {
      const r = await runAgent({ history: [], userText: "go" }, s.deps);
      expect(s.provider.calls.length).toBe(2);
      expect(s.provider.callAt[1]! - s.provider.callAt[0]!).toBeGreaterThanOrEqual(1300);
      const retry = s.aux.find((e) => e.type === "retry") as { delayMs?: number } | undefined;
      expect(retry?.delayMs).toBeGreaterThanOrEqual(1350);
      expect(retry?.delayMs).toBeLessThanOrEqual(1650);
      expect(resultOf(r.events, "t1")?.content).toContain("appended:A#1");
      expect(s.counter.n).toBe(1);
    } finally {
      s.cleanup();
    }
  }, 15_000);

  it("stops with the error once back-to-back seals exceed turnRetries", async () => {
    const s = setup({ turnRetries: 1 });
    s.provider.responses = [
      failing,
      [
        call("m2", "t2", { x: "B" }),
        { kind: "__sleep", ms: 80 },
        {
          kind: "error",
          message: "socket hang up (ECONNRESET)",
        } as StreamEvent,
      ],
      [
        { kind: "text_delta", messageId: "m3", text: "never reached" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    try {
      const r = await runAgent({ history: [], userText: "go" }, s.deps);
      expect(s.provider.calls.length).toBe(2);
      expect(resultOf(r.events, "t1")?.content).toContain("appended:A#1");
      expect(resultOf(r.events, "t2")?.content).toContain("appended:B#2");
      expect(r.events.some((e) => e.type === "error" && /ECONNRESET/.test(e.message))).toBe(true);
      expectPaired(r.events);
    } finally {
      s.cleanup();
    }
  }, 15_000);
});

describe("M2 final stream error pairs never-started calls", () => {
  it("retries exhausted with only unstarted calls: each tool_use gets a not-started stub before the error", async () => {
    const s = setup({ turnRetries: 0 });
    s.provider.responses = [
      [
        call("m1", "t1", { __raw: '{"x": "unfinished' }),
        {
          kind: "error",
          message: "socket hang up (ECONNRESET)",
        } as StreamEvent,
      ],
    ];
    try {
      const r = await runAgent({ history: [], userText: "go" }, s.deps);
      const t1Idx = r.events.findIndex((e) => e.type === "tool_result" && e.toolCallId === "t1");
      const errIdx = r.events.findIndex((e) => e.type === "error");
      expect(t1Idx).toBeGreaterThanOrEqual(0);
      expect(resultOf(r.events, "t1")?.content).toMatch(/before this tool started/);
      expect(t1Idx).toBeLessThan(errIdx);
      expect(s.counter.n).toBe(0);
      expectPaired(r.events);
    } finally {
      s.cleanup();
    }
  }, 15_000);
});
