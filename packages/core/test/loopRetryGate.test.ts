// Tools that early-started during the provider stream keep their real results —
// on finishReason=length (stubMatching does not overwrite) and on a failed
// stream (retryGate seals instead of regenerating).
import { describe, expect, it } from "vitest";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import type { Event } from "../src/types.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 支持 { kind: "__sleep", ms } 伪事件的 mock provider：让提前启动的工具在流结束前跑完。 */
type Step = StreamEvent | { kind: "__sleep"; ms: number };
class SlowMockProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  responses: Step[][] = [];
  calls: StreamChatOptions[] = [];
  /** 每次请求开始时副作用计数器的快照 */
  countAtCall: number[] = [];
  constructor(private readonly counter: { n: number }) {}
  private idx = 0;
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    this.countAtCall.push(this.counter.n);
    const i = this.idx++;
    const plan = this.responses[i] ?? [
      { kind: "text_delta", messageId: `end_${i}`, text: "(no more responses)" },
      { kind: "done", finishReason: "stop" },
    ];
    for (const ev of plan) {
      if (ev.kind === "__sleep") { await sleep(ev.ms); continue; }
      yield ev as StreamEvent;
    }
  }
}

/** 非幂等、有副作用的"写/执行"工具：每次执行计数 +1（模拟 bash 追加写 / git commit）。 */
function makeDeps(cwd: string, provider: ChatProvider, counter: { n: number }, log: string[]) {
  const tools = new ToolRegistry();
  tools.register({
    name: "append_log",
    description: "mock non-idempotent side-effect tool",
    inputSchema: z.object({ x: z.string() }),
    permission: "read" as const, // 读系工具：参数完整即在流中提前启动（写工具永不早启——seal-前批完整性规则）
    async execute(input: { x: string }) {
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
      counter.n += 1;
      log.push(input.x);
      return { content: `appended:${input.x}#${counter.n}` };
    },
  });
  const artifacts = new ArtifactStore(join(cwd, ".codepilot", "artifacts"));
  const permissions = new PermissionEngine({ permissionMode: "auto-edit" });
  return (): AgentDeps => ({
    provider,
    tools,
    artifacts,
    permissions,
    redactText: redactSecrets,
    config: { provider: "anthropic" },
    cwd,
    maxTurns: 6,
  });
}

const call = (messageId: string, id: string, input: unknown, name = "append_log"): StreamEvent => ({
  kind: "tool_call",
  messageId,
  toolCall: { type: "tool_use", id, name, input } as never,
});

const toolResultOf = (events: readonly unknown[], id: string) =>
  events.find(
    (e) => (e as { type?: string }).type === "tool_result" && (e as { toolCallId?: string }).toolCallId === id,
  ) as { content: string; isError?: boolean } | undefined;

const toolCallIn = (events: readonly unknown[], id: string) =>
  events.some(
    (e) => (e as { type?: string }).type === "tool_call" && (e as { id?: string }).id === id,
  );

describe("P0-1 length truncation keeps results of calls that already ran", () => {
  it("settled call: real result + do-not-repeat note reaches the next request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m1-len-"));
    const counter = { n: 0 };
    const log: string[] = [];
    const provider = new SlowMockProvider(counter);
    provider.responses = [
      [
        call("m1", "t1", { x: "A" }), // complete args → early-starts
        { kind: "__sleep", ms: 80 }, // t1 settles before the stream ends
        call("m1", "t2", { __raw: '{"x": "BIG unfinished' }),
        { kind: "done", finishReason: "length" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    try {
      const r = await runAgent({ history: [], userText: "go" }, makeDeps(dir, provider, counter, log)());
      const t1 = toolResultOf(r.events, "t1");
      expect(t1?.content).toContain("appended:A#1");
      expect(t1?.content).toContain("do not re-issue it");
      expect(t1?.content ?? "").not.toMatch(/NOT executed/);
      expect(t1?.isError).toBeFalsy();
      const t2 = toolResultOf(r.events, "t2");
      expect(t2?.isError).toBe(true);
      expect(t2?.content).toMatch(/cut off by the output-token limit.*never started/s);
      expect((t2 as { error?: { code?: string } } | undefined)?.error?.code).toBe("interrupted");
      const audit = r.events.filter(
        (e) => e.type === "tool_invocation" && e.invocationId === "t2",
      );
      expect(audit.map((e) => e.type === "tool_invocation" ? e.phase : "")).toEqual(["finished"]);
      expect(audit[0]).toMatchObject({
        ok: false,
        error: { code: "interrupted", retryable: true, origin: "runtime" },
      });
      expect(JSON.stringify(provider.calls[1]!.messages)).toContain("appended:A#1");
      expect(counter.n).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("running call: completes for real, reported as real with a do-not-repeat note", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m1-len-run-"));
    const counter = { n: 0 };
    const log: string[] = [];
    const provider = new SlowMockProvider(counter);
    provider.responses = [
      [
        call("m1", "t1", { x: "SLOW" }), // early-starts, still running at seal
        { kind: "done", finishReason: "length" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    try {
      const deps = makeDeps(dir, provider, counter, log)();
      const tool = deps.tools.get("append_log")!;
      const inner = tool.execute.bind(tool);
      tool.execute = (async (input: { x: string }) => {
        await sleep(100); // ignores the abort signal on purpose
        return inner(input);
      }) as typeof tool.execute;
      const r = await runAgent({ history: [], userText: "go" }, deps);
      const t1 = toolResultOf(r.events, "t1");
      // In-flight work is never revoked by truncation: the call runs to
      // completion and its REAL result is reported, with a note so the model
      // does not re-issue it.
      expect(t1?.isError).toBeFalsy();
      expect(t1?.content).toContain("appended:SLOW#1");
      expect(t1?.content).toContain("ran to completion");
      expect(t1?.content).toContain("do not re-issue it");
      expect(t1?.content ?? "").not.toMatch(/NOT executed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("P0-1 retryGate: a failed stream never regenerates over a started tool", () => {
  function setup(errorMessage: string) {
    const dir = mkdtempSync(join(tmpdir(), "m1-net-"));
    const counter = { n: 0 };
    const log: string[] = [];
    const provider = new SlowMockProvider(counter);
    provider.responses = [
      [
        call("m1", "t1", { x: "A" }), // early-starts and settles
        { kind: "__sleep", ms: 80 },
        call("m1", "t2", { x: "B" }, "append_log_write"), // write: never starts pre-seal
        { kind: "error", message: errorMessage } as StreamEvent,
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    return { dir, counter, log, provider, deps: makeDeps(dir, provider, counter, log) };
  }

  it("transient error: sealed with the real result, then continues (no regeneration)", async () => {
    const s = setup("socket hang up (ECONNRESET)");
    try {
      const r = await runAgent({ history: [], userText: "go" }, s.deps());
      expect(toolCallIn(r.events, "t1")).toBe(true);
      expect(toolResultOf(r.events, "t1")?.content).toContain("appended:A#1");
      const t2 = toolResultOf(r.events, "t2");
      expect(t2?.isError).toBe(true);
      expect(t2?.content).toMatch(/before this tool started/);
      expect((t2 as { error?: { code?: string } } | undefined)?.error?.code).toBe("interrupted");
      const audit = r.events.filter(
        (e) => e.type === "tool_invocation" && e.invocationId === "t2",
      );
      expect(audit.map((e) => e.type === "tool_invocation" ? e.phase : "")).toEqual(["finished"]);
      expect(audit[0]).toMatchObject({
        ok: false,
        error: { code: "interrupted", retryable: true, origin: "runtime" },
      });
      // The follow-up request carries the real result instead of re-sending the original.
      expect(s.provider.calls.length).toBe(2);
      expect(JSON.stringify(s.provider.calls[1]!.messages)).toContain("appended:A#1");
      expect(s.counter.n).toBe(1);
      expect(s.log).toEqual(["A"]);
      // tool_started is no longer orphaned: it is paired with a tool_result.
      const started = r.events.some(
        (e) => (e as { type?: string }).type === "tool_started" && (e as { toolCallId?: string }).toolCallId === "t1",
      );
      if (started) expect(toolResultOf(r.events, "t1")).toBeDefined();
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("payload too large after a started tool: sealed, and the follow-up request is rebuilt smaller", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m1-sealshrink-"));
    const counter = { n: 0 };
    const log: string[] = [];
    const provider = new SlowMockProvider(counter);
    provider.responses = [
      [
        call("m1", "t1", { x: "A" }), // early-starts and settles
        { kind: "__sleep", ms: 80 },
        { kind: "error", message: "413 Payload Too Large" } as StreamEvent,
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    // Six user/assistant pairs push pair 0's small tool_result before the
    // keep-recent cutoff; under minChars, it survives the default fold.
    const history: Event[] = [];
    for (let i = 0; i < 6; i++) {
      history.push(
        { type: "message", id: `u${i}`, role: "user", content: [{ type: "text", text: `q${i}` }] },
        { type: "message", id: `a${i}`, role: "assistant", content: [{ type: "text", text: `a${i}` }] },
      );
      if (i === 0) {
        history.push(
          { type: "tool_call", id: "old1", name: "read_file", input: { path: "x" } },
          { type: "tool_result", toolCallId: "old1", name: "read_file", content: "SHRINK-MARKER" },
        );
      }
    }
    try {
      const r = await runAgent({ history, userText: "go" }, makeDeps(dir, provider, counter, log)());
      // Sealed, not regenerated: the side effect ran exactly once.
      expect(counter.n).toBe(1);
      expect(toolResultOf(r.events, "t1")?.content).toContain("appended:A#1");
      expect(provider.calls.length).toBe(2);
      // The rejected request still carried the small old result verbatim,
      // unfolded …
      const rejected = JSON.stringify(provider.calls[0]!.messages);
      expect(rejected).toContain("SHRINK-MARKER");
      expect(rejected).not.toContain("[folded tool_result");
      // … while the follow-up spends the shrink owed by the seal: every
      // pre-cutoff tool_result is folded, even one under the size gate.
      const followUp = JSON.stringify(provider.calls[1]!.messages);
      expect(followUp).toContain("[folded tool_result");
      // … and the sealed real result still rides along.
      expect(followUp).toContain("appended:A#1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("fatal error: started tool's result is recorded, then the run stops with the error", async () => {
    const s = setup("401 Unauthorized: invalid api key");
    try {
      const r = await runAgent({ history: [], userText: "go" }, s.deps());
      expect(toolResultOf(r.events, "t1")?.content).toContain("appended:A#1");
      expect(
        r.events.some(
          (e) => (e as { type?: string }).type === "error" &&
            /invalid api key/.test((e as { message?: string }).message ?? ""),
        ),
      ).toBe(true);
      expect(s.provider.calls.length).toBe(1);
      expect(s.counter.n).toBe(1);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("nothing started: still regenerates transparently (unchanged behaviour)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m1-regen-"));
    const counter = { n: 0 };
    const log: string[] = [];
    const provider = new SlowMockProvider(counter);
    provider.responses = [
      [
        call("m1", "t1", { __raw: '{"x": "unfinished' }), // never early-starts
        { kind: "error", message: "socket hang up (ECONNRESET)" } as StreamEvent,
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    try {
      const r = await runAgent({ history: [], userText: "go" }, makeDeps(dir, provider, counter, log)());
      expect(provider.calls.length).toBe(2);
      expect(toolCallIn(r.events, "t1")).toBe(false);
      expect(toolResultOf(r.events, "t1")).toBeUndefined();
      const audit = r.events.filter(
        (e) => e.type === "tool_invocation" && e.invocationId === "t1",
      );
      expect(audit.map((e) => e.type === "tool_invocation" ? e.phase : "")).toEqual(["finished"]);
      expect(audit[0]).toMatchObject({
        ok: false,
        error: { code: "superseded", retryable: true, origin: "runtime" },
      });
      expect(counter.n).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("malformed arguments at a clean stop are terminally audited as validation failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m1-malformed-"));
    const counter = { n: 0 };
    const log: string[] = [];
    const provider = new SlowMockProvider(counter);
    provider.responses = [
      [
        call("m1", "t_bad", { __raw: '{"x": "unfinished' }),
        { kind: "done", finishReason: "stop" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    try {
      const r = await runAgent({ history: [], userText: "go" }, makeDeps(dir, provider, counter, log)());
      const result = toolResultOf(r.events, "t_bad");
      expect(result?.isError).toBe(true);
      expect((result as { error?: { code?: string } } | undefined)?.error?.code).toBe("validation_failed");
      const audit = r.events.filter(
        (e) => e.type === "tool_invocation" && e.invocationId === "t_bad",
      );
      expect(audit.map((e) => e.type === "tool_invocation" ? e.phase : "")).toEqual(["finished"]);
      expect(audit[0]).toMatchObject({
        ok: false,
        error: { code: "validation_failed", retryable: true, origin: "runtime" },
      });
      expect(counter.n).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
