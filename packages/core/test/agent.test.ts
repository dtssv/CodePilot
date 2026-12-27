import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runAgent, hasUnfinishedPlan, isWaitingForUser, looksLikeIncompleteTurn } from "@codepilot/agentloop/agent.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { z } from "zod";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import type { Event } from "../src/types.js";

class MockProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  /** Recorded plans of events to emit, in order. */
  responses: StreamEvent[][] = [];
  /** Recorded stream options. */
  calls: StreamChatOptions[] = [];
  private idx = 0;

  /** When true, a request with toolChoice:"none" yields text instead of the
   * queued tool call — simulating a provider that honors the tool lockout (real
   * providers stop emitting tool calls under toolChoice:"none"). */
  honorToolChoiceNone = false;

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    if (this.honorToolChoiceNone && opts.toolChoice === "none") {
      yield {
        kind: "text_delta",
        messageId: `locked_${this.idx}`,
        text: "stopping — here is what I have",
      };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    const i = this.idx++;
    if (i >= this.responses.length) {
      yield { kind: "text_delta", messageId: "m", text: "(no more responses)" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    for (const ev of this.responses[i]!) yield ev;
  }
}

function makeTool(name: string, perm: "read" | "write" | "execute" | "network", output: string) {
  return {
    name,
    description: `mock ${name}`,
    inputSchema: z.object({ x: z.string() }),
    permission: perm,
    async execute() {
      return { content: output };
    },
  };
}

// A tool that always reports an execution failure (isError), for the
// consecutive-failure track.
function makeErrorTool(name: string, perm: "read" | "write" | "execute" | "network", message: string) {
  return {
    name,
    description: `mock failing ${name}`,
    inputSchema: z.object({ x: z.string() }),
    permission: perm,
    async execute() {
      return { content: message, isError: true };
    },
  };
}

function makeDeps(cwd: string, provider: MockProvider, autoEdit = true) {
  const tools = new ToolRegistry();
  const echo = makeTool("echo", "read", "echoed!");
  tools.register(echo);
  // A write-permission tool so tests can simulate durable progress (resets the
  // no-progress stall streak), mirroring write_file/edit_file — including the
  // real tools' direct wire exposure.
  tools.register({
    ...makeTool("write_file", "write", "wrote!"),
    exposure: "direct" as const,
  });
  // A read tool in EXPLORATION_READ_TOOLS that echoes a distinct body per call
  // (the input `x`), so a varied call is a dedup-cache MISS and reads as NEW
  // evidence — exercising the exploration-stall track rather than the write one.
  tools.register({
    name: "read_file",
    exposure: "direct" as const,
    description: "mock read_file",
    inputSchema: z.object({ x: z.string() }),
    permission: "read" as const,
    async execute(input: { x: string }) {
      return { content: `file body for ${input.x}` };
    },
  });
  const artifacts = new ArtifactStore(join(cwd, ".codepilot", "artifacts"));
  return {
    artifacts,
    permissions: new PermissionEngine({
      permissionMode: autoEdit ? "auto-edit" : "ask",
    }),
    deps(): AgentDeps {
      return {
        provider,
        tools,
        artifacts: this.artifacts,
        permissions: this.permissions,
        redactText: redactSecrets,
        config: { provider: "anthropic" },
        cwd,
        maxTurns: 5,
      };
    },
  };
}

describe("runAgent maxTurns (unset = unlimited, with convergence backstop)", () => {
  it("does not cap turns when maxTurns is unset and well under the convergence cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // 8 tool turns then a final text reply — unset maxTurns allows many loops,
    // and 9 turns is far below any typical opt-in convergence cap, so the
    // convergence backstop does not engage here.
    provider.responses = [];
    for (let i = 0; i < 8; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    provider.responses.push([
      { kind: "text_delta", messageId: "done", text: "finished" },
      { kind: "done", finishReason: "stop" },
    ]);
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    const r = await runAgent({ history: [], userText: "long task" }, deps);
    expect(provider.calls.length).toBe(9);
    expect(r.finalText).toBe("finished");
    expect(r.events.some((e) => e.type === "error" && /maxTurns|convergence/i.test(e.message))).toBe(false);
    // No turn should have tools disabled — we never reached wind-down.
    expect(provider.calls.every((c) => c.toolChoice === undefined)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("winds down via the convergence cap even when maxTurns is unlimited", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // A weak-model stand-in that NEVER stops calling tools (slightly different
    // input each turn, so the exact-signature DoomLoopDetector can't catch it).
    provider.responses = [];
    for (let i = 0; i < 40; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    // maxTurns unlimited; small convergence cap so the test is fast.
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    deps.convergenceCap = 4;
    const r = await runAgent({ history: [], userText: "spin forever" }, deps);
    // Wind-down starts at turn 3 (windDownAt 4, remaining <= 1), where tools
    // are disabled; the run stops at the displayed cap of 4 turns.
    expect(provider.calls.length).toBeLessThanOrEqual(4);
    // At least one turn before the end must have sent toolChoice:"none".
    expect(provider.calls.some((c) => c.toolChoice === "none")).toBe(true);
    // Because this model ignored the lock and kept calling tools, the run hits
    // the convergence backstop and surfaces a recoverable error naming it.
    const err = r.events.find((e) => e.type === "error");
    expect(err && err.type === "error" && err.recoverable).toBe(true);
    expect(err && err.type === "error" && err.message).toMatch(/convergence limit \(4 turns\)/);
    expect(r.events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("lets a stuck model land softly on text at the convergence cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // Model keeps calling tools until wind-down disables them, then answers.
    provider.responses = [];
    for (let i = 0; i < 3; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    // At the wind-down turn (tools disabled) it produces text and stops.
    provider.responses.push([
      {
        kind: "text_delta",
        messageId: "fin",
        text: "answered from what I have",
      },
      { kind: "done", finishReason: "stop" },
    ]);
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    deps.convergenceCap = 4;
    const r = await runAgent({ history: [], userText: "verify forever" }, deps);
    // Clean landing: an answer, no error, idle.
    expect(r.finalText).toBe("answered from what I have");
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    expect(r.events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("disables the convergence backstop when convergenceCap is 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // 70 WRITE turns then text — each write is durable progress, so the
    // no-progress ladder never fires; with the absolute backstop disabled
    // none of these should be capped.
    provider.responses = [];
    for (let i = 0; i < 70; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "write_file",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    provider.responses.push([
      { kind: "text_delta", messageId: "done", text: "finished long task" },
      { kind: "done", finishReason: "stop" },
    ]);
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    deps.convergenceCap = 0;
    const r = await runAgent({ history: [], userText: "genuinely long task" }, deps);
    expect(provider.calls.length).toBe(71);
    expect(r.finalText).toBe("finished long task");
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    expect(provider.calls.every((c) => c.toolChoice === undefined)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not lock tools by default after long read-only spinning (nudge only)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // Model keeps calling a read-only tool with a different input each turn —
    // textually distinct (so the doom loop can't catch it), no durable progress.
    // Peer default: soft/strong nudges only; no toolChoice:"none" lock.
    provider.responses = [];
    for (let i = 0; i < 20; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: `v${i}` },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    provider.responses.push([
      { kind: "text_delta", messageId: "done", text: "finished without lock" },
      { kind: "done", finishReason: "stop" },
    ]);
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    deps.convergenceCap = 500;
    deps.systemPrompt = {
      staticPrefix: "SYS",
      volatileSuffix: "<plan></plan>",
    };
    const r = await runAgent({ history: [], userText: "verify in circles" }, deps);
    expect(provider.calls.length).toBe(21);
    expect(provider.calls.every((c) => c.toolChoice === undefined)).toBe(true);
    expect(r.finalText).toBe("finished without lock");
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    const allSys = provider.calls
      .flatMap((c) => c.messages.filter((m) => m.role === "system"))
      .flatMap((m) => m.content)
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
    expect(allSys).toMatch(/no durable progress/i);
    rmSync(dir, { recursive: true, force: true });
  });

  it("locks tools when config.convergence.noProgressLock is set (opt-in soft land)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.honorToolChoiceNone = true;
    provider.responses = [];
    for (let i = 0; i < 30; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: `v${i}` },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config, convergence: { noProgressLock: 16 } };
    delete deps.config.maxTurns;
    deps.convergenceCap = 500;
    const r = await runAgent({ history: [], userText: "verify in circles" }, deps);
    expect(provider.calls.length).toBe(17);
    expect(provider.calls.filter((c) => c.toolChoice === "none").length).toBe(1);
    expect(provider.calls[16]!.toolChoice).toBe("none");
    expect(r.finalText).toBe("stopping — here is what I have");
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    expect(r.events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not throttle a long task that keeps making durable progress", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // 24 turns that alternate: a few read-only probes, then a write. Durable
    // progress resets the no-progress streak; with an opt-in lock the run still
    // never hits it, and with the default (lock off) tools stay available.
    provider.responses = [];
    for (let i = 0; i < 24; i++) {
      const isWrite = i % 4 === 3; // write every 4th turn → streak never hits 16
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: isWrite ? "write_file" : "echo",
            input: { x: `v${i}` },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    provider.responses.push([
      { kind: "text_delta", messageId: "done", text: "task complete" },
      { kind: "done", finishReason: "stop" },
    ]);
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    deps.convergenceCap = 500;
    const r = await runAgent({ history: [], userText: "long implementation task" }, deps);
    // Ran all 24 tool turns + the final text (no lock, no early stop).
    expect(provider.calls.length).toBe(25);
    expect(r.finalText).toBe("task complete");
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    // Tools were never disabled — durable progress kept resetting the streak.
    expect(provider.calls.every((c) => c.toolChoice === undefined)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("emits a recoverable error when a configured maxTurns cap is hit mid-tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "echo",
            input: { x: "1" },
          },
        },
        { kind: "done", finishReason: "stop" },
      ],
      [
        {
          kind: "tool_call",
          messageId: "m2",
          toolCall: {
            type: "tool_use",
            id: "t2",
            name: "echo",
            input: { x: "2" },
          },
        },
        { kind: "done", finishReason: "stop" },
      ],
      [
        {
          kind: "tool_call",
          messageId: "m3",
          toolCall: {
            type: "tool_use",
            id: "t3",
            name: "echo",
            input: { x: "3" },
          },
        },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const deps = { ...f.deps(), maxTurns: 2 };
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(provider.calls.length).toBe(2);
    const err = r.events.find((e) => e.type === "error");
    expect(err && err.type === "error" && err.recoverable).toBe(true);
    expect(err && err.type === "error" && err.message).toMatch(/maxTurns \(2\)/);
    expect(r.events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    // Hard tool-lockout at the budget boundary: the LAST turn (turn 1, the
    // final one before the cap) must send `toolChoice:"none"` so the model
    // physically cannot start another tool call; the first turn must not.
    expect(provider.calls[0]!.toolChoice).toBeUndefined();
    expect(provider.calls[1]!.toolChoice).toBe("none");
    rmSync(dir, { recursive: true, force: true });
  });

  it("soft-lands a sub-agent at its step budget (synthesis urge, no hard error)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // First turn uses tools; the last displayed turn synthesizes.
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "echo",
            input: { x: "1" },
          },
        },
        { kind: "done", finishReason: "stop" },
      ],
      [
        {
          kind: "text_delta",
          messageId: "m2",
          text: "### Findings\n- done\n\n### Key references\n- none\n\n### Recommendations\n- none",
        },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const deps = { ...f.deps(), maxTurns: 2, isSubagent: true };
    const r = await runAgent({ history: [], userText: "go" }, deps);
    // Soft landing on the last displayed turn: no error, idle, synthesized conclusion.
    expect(provider.calls.length).toBe(2);
    expect(provider.calls[1]!.toolChoice).toBe("none");
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    expect(r.events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    expect(r.finalText).toMatch(/Findings/);
    expect(r.reachedTurnBudget).toBe(false);
    expect(r.stopReason).toBe("completed");
    rmSync(dir, { recursive: true, force: true });
  });

  // Graceful wind-down: soft nudges ride `<runtime_context>`; the tool-lock
  // wrap-up is a trailing user message so the cached prefix stays stable.
  // These pin the gradient + its carriers.
  function roleText(opts: StreamChatOptions, role: "system" | "user"): string {
    return opts.messages
      .filter((m) => m.role === role)
      .flatMap((m) => m.content)
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
  }
  function systemText(opts: StreamChatOptions): string {
    return roleText(opts, "system");
  }
  function trailingUserText(opts: StreamChatOptions): string {
    const users = opts.messages.filter((m) => m.role === "user");
    const last = users[users.length - 1];
    if (!last) return "";
    return last.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  }

  it("injects a graded wind-down nudge on the last two turns (main session)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // maxTurns 4 → turns 0..3. Keep calling tools so we reach the wind-down.
    provider.responses = [];
    for (let i = 0; i < 4; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    const deps = {
      ...f.deps(),
      maxTurns: 4,
      // A minimal system prompt so liveContext (soft nudge) is injected.
      systemPrompt: { staticPrefix: "SYS", volatileSuffix: "<plan></plan>" },
    };
    await runAgent({ history: [], userText: "go" }, deps);
    // turn 2 (remaining == 2): soft tier-stable "few turns left" nudge still
    // rides runtime_context (no tool lock yet).
    expect(systemText(provider.calls[2]!)).toMatch(/few turns left in the configured budget/i);
    // turn 3 (remaining == 1): hard wrap-up is a trailing user + toolChoice none
    // — not stuffed into runtime_context.
    const locked = provider.calls[3]!;
    expect(locked.toolChoice).toBe("none");
    expect(locked.tools?.length ?? 0).toBeGreaterThan(0);
    const wrapUp = trailingUserText(locked);
    expect(wrapUp).toMatch(/reached the configured turn budget for this task/);
    expect(wrapUp).toMatch(/[Dd]o NOT call any more/);
    expect(wrapUp).toMatch(/remaining unfinished|list remaining/i);
    expect(systemText(locked)).not.toMatch(/reached the configured turn budget for this task/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives a sub-agent a synthesis nudge at the wind-down lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [];
    for (let i = 0; i < 3; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    const deps = {
      ...f.deps(),
      maxTurns: 2,
      isSubagent: true,
      systemPrompt: { staticPrefix: "SYS", volatileSuffix: "<plan></plan>" },
    };
    await runAgent({ history: [], userText: "go" }, deps);
    // Lock-tier wrap-up is a trailing user nudging qualitative synthesis —
    // no rigid section template (conclusions are free-form).
    const wrapUps = provider.calls.map(trailingUserText).join("\n---\n");
    expect(wrapUps).toMatch(/conclusion NOW/);
    expect(wrapUps).toMatch(/what you did|what you found/);
    expect(wrapUps).not.toMatch(/### Findings/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("plan sub-agent wind-down nudges synthesis without a rigid section template", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [];
    for (let i = 0; i < 3; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    const deps = {
      ...f.deps(),
      maxTurns: 2,
      isSubagent: true,
      subagentProfile: "plan" as const,
      systemPrompt: { staticPrefix: "SYS", volatileSuffix: "<plan></plan>" },
    };
    await runAgent({ history: [], userText: "go" }, deps);
    const wrapUps = provider.calls.map(trailingUserText).join("\n---\n");
    expect(wrapUps).toMatch(/conclusion NOW/);
    expect(wrapUps).not.toMatch(/### Plan/);
    expect(wrapUps).not.toMatch(/### Findings/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("drives the wind-down from config.convergence.cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [];
    for (let i = 0; i < 40; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    // No flat convergenceCap; the nested block governs instead.
    deps.config.convergence = { cap: 4 };
    const r = await runAgent({ history: [], userText: "spin" }, deps);
    expect(provider.calls.length).toBeLessThanOrEqual(4);
    expect(provider.calls.some((c) => c.toolChoice === "none")).toBe(true);
    const err = r.events.find((e) => e.type === "error");
    expect(err && err.type === "error" && err.message).toMatch(/convergence limit \(4 turns\)/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("never locks tools on convergence when config.convergence.cap is 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // 70 WRITE turns then text — each write is durable progress, so the
    // no-progress ladder never fires; with the cap disabled none of these
    // should be capped.
    provider.responses = [];
    for (let i = 0; i < 70; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "write_file",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    provider.responses.push([
      { kind: "text_delta", messageId: "fin", text: "done" },
      { kind: "done", finishReason: "stop" },
    ]);
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    deps.config.convergence = { cap: 0 };
    const r = await runAgent({ history: [], userText: "long write task" }, deps);
    expect(r.finalText).toBe("done");
    expect(provider.calls.every((c) => c.toolChoice === undefined)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("emits a per-turn turn_budget snapshot with the governing ceiling and warning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // maxTurns 4 → turns 0..3; keep calling tools so we reach the wind-down.
    provider.responses = [];
    for (let i = 0; i < 4; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    // turn_budget is a host-only control event (not persisted into r.events);
    // capture it via onEvent.
    const seen: Event[] = [];
    const deps = {
      ...f.deps(),
      maxTurns: 4,
      onEvent: async (e: Event) => {
        seen.push(e);
      },
    };
    await runAgent({ history: [], userText: "go" }, deps);
    const budgets = seen.filter((e) => e.type === "turn_budget");
    expect(budgets.length).toBeGreaterThan(0);
    // Governing ceiling is the finite maxTurns (no convergence cap lower).
    for (const b of budgets) {
      expect(b.type === "turn_budget" && b.maxTurns).toBe(4);
    }
    // The last two turns (remaining <= 2) carry the warning flag.
    const warned = budgets.filter((b) => b.type === "turn_budget" && b.warning === true);
    expect(warned.length).toBeGreaterThanOrEqual(1);
    rmSync(dir, { recursive: true, force: true });
  });

  it("enables an early no-progress lock via config.convergence.noProgressLock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.honorToolChoiceNone = true;
    // Read-only calls make no durable progress; an opt-in low lock threshold
    // should disable tools early (toolChoice:"none").
    provider.responses = [];
    for (let i = 0; i < 10; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "echo",
            input: { x: String(i) },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    deps.config.convergence = {
      noProgressLock: 3,
      noProgressStrong: 2,
      noProgressSoft: 1,
    };
    const r = await runAgent({ history: [], userText: "spin read-only" }, deps);
    const lockedIdx = provider.calls.findIndex((c) => c.toolChoice === "none");
    expect(lockedIdx).toBeGreaterThanOrEqual(0);
    expect(lockedIdx).toBeLessThan(8);
    expect(r.events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  // Exploration-stall track: a pure read-only investigation (no writes) that
  // keeps surfacing NEW evidence must NOT get write-ladder "go write" nudges.
  // Soft/strong exploration nudges may fire; lock is opt-in.
  function liveText(opts: StreamChatOptions): string {
    return opts.messages
      .filter((m) => m.role === "system")
      .flatMap((m) => m.content)
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
  }

  // Genuinely distinct per-turn intents (consecutive bigram-Jaccard well below
  // the 0.7 reworded-spin veto), so a turn's new read actually resets the
  // exploration track instead of being vetoed as restated spinning.
  const DISTINCT_INTENTS = [
    "Checking how the parser tokenizes nested blocks.",
    "Now I want to understand database retry timing.",
    "Let me trace where the auth header gets dropped.",
    "Investigating the cache eviction policy next.",
    "Does the scheduler respect task priority ordering?",
    "Looking into why websocket frames arrive late.",
    "Examining the migration that renamed the column.",
    "Reading the retry backoff math for correctness.",
    "Where does the config loader resolve defaults?",
    "Tracing the signal that cancels an in-flight job.",
    "How are temp files cleaned up on a crash here.",
    "Verifying the hash function distributes evenly.",
    "What path does an upload take before storage?",
    "Finding the lock that guards the write queue.",
    "Does compaction ever drop a pinned message?",
    "Studying how the sandbox maps host directories.",
    "Which module owns the session index rebuild?",
    "Checking the fallback when sqlite open fails.",
    "Reviewing the topological order of subtasks.",
    "How does the provider choose a small model?",
    "Reading the redaction patterns for secrets.",
    "Where is the turn budget ceiling computed?",
    "Tracing a steer message through the drain.",
    "Examining the artifact spill threshold logic.",
    "What triggers a force compaction on overflow?",
    "Looking at the plan-step status transitions.",
    "How are MCP resources listed and cached?",
    "Finding where image mentions get resolved.",
    "Does the reducer upsert user events by id?",
    "Checking the heartbeat on the daemon socket.",
  ];

  it("does not let the write ladder kill a read-only probe that keeps finding new evidence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // 14 read_file turns, each with distinct input (dedup-cache MISS → new
    // evidence) and distinct intent text (no reworded-spin veto). Exploration
    // progress resets turnsSinceNoProgress, so the write ladder's soft/strong
    // "go write something" nudges must NOT fire.
    provider.responses = [];
    for (let i = 0; i < 14; i++) {
      provider.responses.push([
        { kind: "text_delta", messageId: `m${i}`, text: DISTINCT_INTENTS[i]! },
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "read_file",
            input: { x: `src/file_${i}.ts` },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    provider.responses.push([
      { kind: "text_delta", messageId: "fin", text: "root cause identified" },
      { kind: "done", finishReason: "stop" },
    ]);
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    deps.convergenceCap = 500;
    const r = await runAgent({ history: [], userText: "find the root cause" }, deps);
    // Ran all 14 probes + final text; never locked.
    expect(r.finalText).toBe("root cause identified");
    expect(provider.calls.every((c) => c.toolChoice === undefined)).toBe(true);
    // The write ladder's "no durable progress / go write something" nudges must
    // never have fired — this is a legitimate read-only investigation.
    const allSys = provider.calls.map(liveText).join("\n---\n");
    expect(allSys).not.toMatch(/no durable progress/i);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not lock a long read-only run by default even while each read is 'new'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // 30 read_file turns with distinct evidence + intent. Peer default: no
    // exploration lock — run continues until the model stops itself.
    provider.responses = [];
    for (let i = 0; i < 30; i++) {
      provider.responses.push([
        { kind: "text_delta", messageId: `m${i}`, text: DISTINCT_INTENTS[i]! },
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "read_file",
            input: { x: `src/file_${i}.ts` },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    provider.responses.push([
      { kind: "text_delta", messageId: "fin", text: "done exploring" },
      { kind: "done", finishReason: "stop" },
    ]);
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config };
    delete deps.config.maxTurns;
    deps.convergenceCap = 500;
    deps.systemPrompt = {
      staticPrefix: "SYS",
      volatileSuffix: "<plan></plan>",
    };
    const r = await runAgent({ history: [], userText: "keep exploring" }, deps);
    expect(provider.calls.length).toBe(31);
    expect(provider.calls.every((c) => c.toolChoice === undefined)).toBe(true);
    expect(r.finalText).toBe("done exploring");
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    const allSys = provider.calls.map(liveText).join("\n---\n");
    expect(allSys).toMatch(/exploring for several turns|spent many turns reading/i);
    rmSync(dir, { recursive: true, force: true });
  });

  it("locks tools when config.convergence.noExplorationLock is set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.honorToolChoiceNone = true;
    provider.responses = [];
    for (let i = 0; i < 30; i++) {
      provider.responses.push([
        { kind: "text_delta", messageId: `m${i}`, text: DISTINCT_INTENTS[i]! },
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "read_file",
            input: { x: `src/file_${i}.ts` },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config, convergence: { noExplorationLock: 24 } };
    delete deps.config.maxTurns;
    deps.convergenceCap = 500;
    const r = await runAgent({ history: [], userText: "keep exploring" }, deps);
    expect(provider.calls.length).toBe(25);
    expect(provider.calls[24]!.toolChoice).toBe("none");
    expect(provider.calls.filter((c) => c.toolChoice === "none").length).toBe(1);
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    expect(r.events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("treats a repeated identical read as no new evidence (dedup replay is spinning)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.honorToolChoiceNone = true;
    // Same input every turn → after the first, dedup replay = NOT new evidence.
    // Opt-in write-ladder lock (16) must govern.
    provider.responses = [];
    for (let i = 0; i < 20; i++) {
      provider.responses.push([
        {
          kind: "text_delta",
          messageId: `m${i}`,
          text: `Attempt ${i}: let me look again at the configuration file contents here.`,
        },
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "read_file",
            input: { x: "same/path.ts" },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config, convergence: { noProgressLock: 16 } };
    delete deps.config.maxTurns;
    deps.convergenceCap = 500;
    const r = await runAgent({ history: [], userText: "re-read in circles" }, deps);
    expect(provider.calls.length).toBe(18);
    expect(provider.calls[17]!.toolChoice).toBe("none");
    expect(r.events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("vetoes an exploration reset when the intent is reworded spinning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.honorToolChoiceNone = true;
    // Distinct reads but near-identical intent → veto holds off exploringForward;
    // opt-in write-ladder lock governs.
    provider.responses = [];
    for (let i = 0; i < 20; i++) {
      provider.responses.push([
        {
          kind: "text_delta",
          messageId: `m${i}`,
          text: "Next I will check the handler to understand the failure.",
        },
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "read_file",
            input: { x: `src/file_${i}.ts` },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    delete (deps as { maxTurns?: number }).maxTurns;
    deps.config = { ...deps.config, convergence: { noProgressLock: 16 } };
    delete deps.config.maxTurns;
    deps.convergenceCap = 500;
    const r = await runAgent({ history: [], userText: "reworded spin" }, deps);
    expect(provider.calls.length).toBe(18);
    expect(provider.calls[17]!.toolChoice).toBe("none");
    expect(r.events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not count an empty read result as new evidence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.honorToolChoiceNone = true;
    const tools = new ToolRegistry();
    tools.register(makeTool("echo", "read", "echoed!"));
    tools.register(makeTool("write_file", "write", "wrote!"));
    tools.register({
      name: "grep",
      description: "mock grep",
      inputSchema: z.object({ x: z.string() }),
      permission: "read" as const,
      async execute() {
        return { content: "" };
      },
    });
    const artifacts = new ArtifactStore(join(dir, ".codepilot", "artifacts"));
    provider.responses = [];
    for (let i = 0; i < 20; i++) {
      provider.responses.push([
        {
          kind: "text_delta",
          messageId: `m${i}`,
          text: `Search ${i}: looking for a distinct symbol number ${i} across the tree.`,
        },
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "grep",
            input: { x: `sym${i}` },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    const deps: AgentDeps = {
      provider,
      tools,
      artifacts,
      permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
      redactText: redactSecrets,
      config: { provider: "anthropic", convergence: { noProgressLock: 16 } },
      cwd: dir,
      convergenceCap: 500,
    };
    const r = await runAgent({ history: [], userText: "empty searches" }, deps);
    expect(provider.calls.length).toBe(17);
    expect(provider.calls[16]!.toolChoice).toBe("none");
    expect(r.events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  // Consecutive-failure track (orthogonal to the progress ladders): several
  // turns in a row of only tool errors steer the model to change approach or
  // report a blocker, WITHOUT locking tools.
  function depsWithErrorTool(dir: string, provider: MockProvider): AgentDeps {
    const tools = new ToolRegistry();
    tools.register(makeTool("echo", "read", "echoed!"));
    tools.register(makeTool("write_file", "write", "wrote!"));
    tools.register(makeErrorTool("run", "execute", "Error: command failed with exit code 1"));
    const artifacts = new ArtifactStore(join(dir, ".codepilot", "artifacts"));
    const deps: AgentDeps = {
      provider,
      tools,
      artifacts,
      permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
      redactText: redactSecrets,
      config: { provider: "anthropic" },
      cwd: dir,
      convergenceCap: 500,
      // A minimal system prompt so the per-turn runtime_context (which carries
      // steer notices) is emitted as a system message the test can inspect.
      systemPrompt: { staticPrefix: "SYS", volatileSuffix: "<plan></plan>" },
    };
    return deps;
  }

  it("nudges to change approach after consecutive all-error turns (no tool lock)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // 5 turns of a failing tool, then a final text turn. The notice must fire
    // on the turn AFTER the 3rd failure (streak reaches 3 at the end of turn 2,
    // so turn index 3 carries it) and tools must NOT be locked.
    provider.responses = [];
    for (let i = 0; i < 5; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "run",
            input: { x: `cmd${i}` },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    provider.responses.push([
      {
        kind: "text_delta",
        messageId: "fin",
        text: "I am blocked: the command keeps failing.",
      },
      { kind: "done", finishReason: "stop" },
    ]);
    const deps = depsWithErrorTool(dir, provider);
    const r = await runAgent({ history: [], userText: "run the build" }, deps);
    const sysPerTurn = provider.calls.map((c) =>
      c.messages
        .filter((m) => m.role === "system")
        .flatMap((m) => m.content)
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("\n"),
    );
    // The failure notice is present from the turn after the 3rd failure on.
    expect(sysPerTurn[3]).toMatch(/only tool errors/i);
    // It does not lock tools — a different approach may still work.
    expect(provider.calls.every((c) => c.toolChoice === undefined)).toBe(true);
    // Earlier turns (before the streak hit 3) carry no failure notice.
    expect(sysPerTurn[0]).not.toMatch(/only tool errors/i);
    expect(sysPerTurn[2]).not.toMatch(/only tool errors/i);
    expect(r.finalText).toMatch(/blocked/i);
    rmSync(dir, { recursive: true, force: true });
  });

  it("resets the consecutive-failure streak on any successful tool call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    // fail, fail, SUCCEED, fail, fail — the success at turn 2 resets the streak,
    // so it never reaches 3 and the failure notice never fires.
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m0",
          toolCall: {
            type: "tool_use",
            id: "t0",
            name: "run",
            input: { x: "a" },
          },
        },
        { kind: "done", finishReason: "stop" },
      ],
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "run",
            input: { x: "b" },
          },
        },
        { kind: "done", finishReason: "stop" },
      ],
      [
        {
          kind: "tool_call",
          messageId: "m2",
          toolCall: {
            type: "tool_use",
            id: "t2",
            name: "echo",
            input: { x: "ok" },
          },
        },
        { kind: "done", finishReason: "stop" },
      ],
      [
        {
          kind: "tool_call",
          messageId: "m3",
          toolCall: {
            type: "tool_use",
            id: "t3",
            name: "run",
            input: { x: "c" },
          },
        },
        { kind: "done", finishReason: "stop" },
      ],
      [
        {
          kind: "tool_call",
          messageId: "m4",
          toolCall: {
            type: "tool_use",
            id: "t4",
            name: "run",
            input: { x: "d" },
          },
        },
        { kind: "done", finishReason: "stop" },
      ],
      [
        { kind: "text_delta", messageId: "fin", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const deps = depsWithErrorTool(dir, provider);
    const r = await runAgent({ history: [], userText: "mixed outcomes" }, deps);
    const allSys = provider.calls
      .map((c) =>
        c.messages
          .filter((m) => m.role === "system")
          .flatMap((m) => m.content)
          .map((b) => (b.type === "text" ? b.text : ""))
          .join("\n"),
      )
      .join("\n---\n");
    expect(allSys).not.toMatch(/only tool errors/i);
    expect(r.finalText).toBe("done");
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives a sub-agent a blocker-report variant of the failure notice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [];
    for (let i = 0; i < 5; i++) {
      provider.responses.push([
        {
          kind: "tool_call",
          messageId: `m${i}`,
          toolCall: {
            type: "tool_use",
            id: `t${i}`,
            name: "run",
            input: { x: `cmd${i}` },
          },
        },
        { kind: "done", finishReason: "stop" },
      ]);
    }
    provider.responses.push([
      {
        kind: "text_delta",
        messageId: "fin",
        text: "### Blocker\n- command fails",
      },
      { kind: "done", finishReason: "stop" },
    ]);
    const deps = { ...depsWithErrorTool(dir, provider), isSubagent: true };
    await runAgent({ history: [], userText: "run the build" }, deps);
    const sysPerTurn = provider.calls.map((c) =>
      c.messages
        .filter((m) => m.role === "system")
        .flatMap((m) => m.content)
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("\n"),
    );
    expect(sysPerTurn[3]).toMatch(/only tool errors/i);
    expect(sysPerTurn[3]).toMatch(/report the blocker/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("runAgent (mock provider)", () => {
  it("runs a single turn with no tool calls and returns the final text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        { kind: "text_delta", messageId: "m1", text: "hi " },
        { kind: "text_delta", messageId: "m1", text: "there" },
        { kind: "usage", usage: { input: 10, output: 5 } },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const r = await runAgent({ history: [], userText: "hello" }, f.deps());
    expect(r.finalText).toBe("hi there");
    expect(r.hadToolCalls).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("onUsage receives one final usage total per provider request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        { kind: "text_delta", messageId: "m1", text: "ok" },
        { kind: "usage", usage: { input: 100, output: 10, cacheRead: 40 } },
        { kind: "usage", usage: { input: 100, output: 10, cacheRead: 40 } },
        { kind: "done", finishReason: "stop" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "usage", usage: { input: 200, output: 5, cacheRead: 150 } },
        { kind: "usage", usage: { input: 200, output: 5, cacheRead: 150 } },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    // Force a second turn via a tool call on the first response.
    provider.responses[0] = [
      {
        kind: "tool_call",
        messageId: "m1",
        toolCall: {
          type: "tool_use",
          id: "t1",
          name: "echo",
          input: { x: "y" },
        },
      },
      { kind: "usage", usage: { input: 100, output: 4 } },
      { kind: "usage", usage: { input: 100, output: 10, cacheRead: 40 } },
      { kind: "done", finishReason: "tool_use" },
    ];
    const f = makeDeps(dir, provider);
    const deltas: Array<{ input: number; output: number; cacheRead?: number }> = [];
    const usageTotal = { input: 0, output: 0, cacheRead: 0 };
    const r = await runAgent(
      { history: [], userText: "go" },
      {
        ...f.deps(),
        onUsage: (u) => {
          deltas.push({
            input: u.input ?? 0,
            output: u.output ?? 0,
            cacheRead: u.cacheRead,
          });
          usageTotal.input += u.input ?? 0;
          usageTotal.output += u.output ?? 0;
          usageTotal.cacheRead += u.cacheRead ?? 0;
        },
      },
    );
    expect(r.finalText).toBe("done");
    expect(deltas).toEqual([
      { input: 100, output: 10, cacheRead: 40 },
      { input: 200, output: 5, cacheRead: 150 },
    ]);
    expect(usageTotal).toEqual({ input: 300, output: 15, cacheRead: 190 });
    // Streaming gateways may emit cumulative usage on every chunk; the durable
    // transcript still gets exactly one row per provider request, with the final
    // cache state rather than many misleading zero-cache partial rows.
    expect(r.events.filter((e) => e.type === "usage").map((e) => e.usage)).toEqual([
      {
        input: 100,
        output: 10,
        cacheRead: 40,
        cacheWrite: 0,
        cacheBreakpoints: 0,
      },
      {
        input: 200,
        output: 5,
        cacheRead: 150,
        cacheWrite: 0,
        cacheBreakpoints: 0,
      },
    ]);
    const usageEvents = r.events.filter((e) => e.type === "usage");
    expect(usageEvents).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs tool calls and loops until no more tool calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "echo",
            input: { x: "y" },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const r = await runAgent({ history: [], userText: "go" }, f.deps());
    expect(r.finalText).toBe("done");
    expect(r.hadToolCalls).toBe(true);
    expect(provider.calls.length).toBe(2);
    // After the first turn the tool result should be present in the second
    // call's messages.
    const secondCallMessages = provider.calls[1]!.messages;
    const toolResults = secondCallMessages.flatMap((m) => m.content).filter((c) => c.type === "tool_result");
    expect(toolResults.length).toBeGreaterThan(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not resend the prompt when the host appends events to the history it passed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "echo",
            input: { x: "y" },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    // Like Session: the live transcript doubles as the run's history.
    const transcript: Event[] = [];
    await runAgent({ history: transcript, userText: "ask me once" }, { ...f.deps(), onEvent: (e) => void transcript.push(e) });
    const roles = provider.calls[1]!.messages.map((m) => m.role);
    // Trailing system = runtime_context (progress ledger): injected after the
    // transcript tail, never part of the persisted conversation.
    expect(roles).toEqual(["user", "assistant", "user", "system"]);
    const prompts = provider.calls[1]!.messages.flatMap((m) => m.content).filter((c) => c.type === "text" && c.text.includes("ask me once"));
    expect(prompts).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves unfinished plan steps open when the run ends (no auto-complete)", async () => {
    const { planTool } = await import("@codepilot/tools/plan.js");
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    const steps = [
      { id: "1", title: "step 1", status: "in_progress" as const },
      { id: "2", title: "step 2", status: "pending" as const },
    ];
    // Soft-continues while the plan is open; after the cap, end without rewriting steps.
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "p1",
            name: "plan",
            input: { action: "update", steps },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "here is the report" },
        { kind: "done", finishReason: "stop" },
      ],
      [
        { kind: "text_delta", messageId: "m3", text: "still summarizing" },
        { kind: "done", finishReason: "stop" },
      ],
      [
        { kind: "text_delta", messageId: "m4", text: "handoff with work left" },
        { kind: "done", finishReason: "stop" },
      ],
      [
        {
          kind: "text_delta",
          messageId: "m5",
          text: "final after soft-resume cap",
        },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    deps.tools.register(planTool);
    const r = await runAgent({ history: [], userText: "go" }, deps);
    const plans = r.events.filter((e): e is Extract<Event, { type: "plan" }> => e.type === "plan");
    expect(plans).toHaveLength(1);
    expect(plans[0]!.steps.map((s) => s.status)).toEqual(["in_progress", "pending"]);
    expect(r.finalText).toBe("final after soft-resume cap");
    // plan update + initial text + 3 soft resumes = 5 provider calls
    expect(provider.calls.length).toBe(5);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not rewrite an already-completed plan on final text", async () => {
    const { planTool } = await import("@codepilot/tools/plan.js");
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    const steps = [
      { id: "1", title: "step 1", status: "completed" as const },
      { id: "2", title: "step 2", status: "completed" as const },
    ];
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "p1",
            name: "plan",
            input: { action: "update", steps },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "all done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    deps.tools.register(planTool);
    const r = await runAgent({ history: [], userText: "go" }, deps);
    const plans = r.events.filter((e): e is Extract<Event, { type: "plan" }> => e.type === "plan");
    expect(plans).toHaveLength(1);
    expect(plans[0]!.steps.map((s) => s.status)).toEqual(["completed", "completed"]);
    expect(r.finalText).toBe("all done");
    expect(provider.calls.length).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it("respects abort signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    const controller = new AbortController();
    controller.abort();
    provider.responses = [];
    const f = makeDeps(dir, provider);
    const r = await runAgent({ history: [], userText: "go" }, { ...f.deps(), signal: controller.signal });
    expect(r.finalText).toBe("");
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not emit an error row when the stream is aborted mid-turn (Stop)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const controller = new AbortController();
    const provider: ChatProvider = {
      name: "mock-abort",
      defaultModel: "mock",
      smallModel: "mock",
      async *stream(_opts) {
        yield { kind: "text_delta", messageId: "m", text: "partial" };
        controller.abort();
        throw new DOMException("This operation was aborted", "AbortError");
      },
    };
    const events: Event[] = [];
    const f = makeDeps(dir, new MockProvider());
    await runAgent(
      { history: [], userText: "go" },
      {
        ...f.deps(),
        provider,
        signal: controller.signal,
        onEvent: (e) => {
          events.push(e);
        },
      },
    );
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(events.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("emits status events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [[{ kind: "done", finishReason: "stop" }]];
    const f = makeDeps(dir, provider);
    const events: import("../src/types.js").Event[] = [];
    const r = await runAgent(
      { history: [], userText: "go" },
      {
        ...f.deps(),
        onEvent: (e) => {
          events.push(e);
        },
      },
    );
    const statuses = events.filter((e) => e.type === "status") as Array<{
      type: "status";
      status: string;
    }>;
    expect(statuses.some((s) => s.status === "running")).toBe(true);
    expect(statuses.some((s) => s.status === "idle")).toBe(true);
    void r;
    rmSync(dir, { recursive: true, force: true });
  });

  it("spills large tool results to an artifact so fold stubs stay recoverable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    const tools = new ToolRegistry();
    tools.register(makeTool("echo", "read", "x".repeat(2000)));
    const artifacts = new ArtifactStore(join(dir, ".codepilot", "artifacts"));
    const permissions = new PermissionEngine({ permissionMode: "auto-edit" });
    const deps: AgentDeps = {
      provider,
      tools,
      artifacts,
      permissions,
      redactText: redactSecrets,
      config: { provider: "anthropic" },
      cwd: dir,
      maxTurns: 5,
    };
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "echo",
            input: { x: "y" },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const events: import("../src/types.js").Event[] = [];
    await runAgent(
      { history: [], userText: "go" },
      {
        ...deps,
        onEvent: (e) => {
          events.push(e);
        },
      },
    );
    const tr = events.find((e) => e.type === "tool_result") as { type: "tool_result"; artifactRef?: string; content: string } | undefined;
    expect(tr).toBeDefined();
    // >400 chars with no tool-provided ref → agent attached one.
    expect(tr!.content.length).toBeGreaterThan(400);
    expect(tr!.artifactRef).toMatch(/^art_[a-f0-9]+$/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves small tool results without an artifactRef", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "echo",
            input: { x: "y" },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      [{ kind: "done", finishReason: "stop" }],
    ];
    const f = makeDeps(dir, provider);
    const events: import("../src/types.js").Event[] = [];
    await runAgent(
      { history: [], userText: "go" },
      {
        ...f.deps(),
        onEvent: (e) => {
          events.push(e);
        },
      },
    );
    const tr = events.find((e) => e.type === "tool_result") as { type: "tool_result"; artifactRef?: string; content: string } | undefined;
    expect(tr).toBeDefined();
    expect(tr!.content).toBe("echoed!");
    expect(tr!.artifactRef).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

vi.restoreAllMocks();

describe("runAgent output-token truncation", () => {
  it("resumes a reply cut off by the length limit instead of ending the run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        { kind: "text_delta", messageId: "m1", text: "part one, " },
        { kind: "done", finishReason: "length" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "part two" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const r = await runAgent({ history: [], userText: "write a lot" }, f.deps());
    expect(provider.calls.length).toBe(2);
    expect(r.finalText).toBe("part one, part two");
    const last = provider.calls[1]!.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(JSON.stringify(last.content)).toContain("cut off by the output-token limit");
    // The resume prompt is provider-only; the transcript never shows it.
    expect(r.events.filter((e) => e.type === "message" && e.role === "user")).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });

  it("changes reasoning controls when max_tokens is consumed before any visible output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        {
          kind: "thinking_delta",
          messageId: "m1",
          text: "private analysis with no visible answer",
        },
        { kind: "done", finishReason: "max_tokens" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "visible recovery" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    deps.config = {
      ...deps.config,
      maxTokens: 32_000,
      thinkingBudget: 32_000,
      reasoningEffort: "high",
    };
    const r = await runAgent({ history: [], userText: "solve" }, deps);

    expect(provider.calls.length).toBe(2);
    expect(provider.calls[0]?.thinkingBudget).toBe(32_000);
    expect(provider.calls[0]?.reasoningEffort).toBe("high");
    expect(provider.calls[1]?.thinkingBudget).toBe(0);
    expect(provider.calls[1]?.reasoningEffort).toBeUndefined();
    expect(r.finalText).toBe("visible recovery");

    const last = provider.calls[1]!.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(JSON.stringify(last.content)).toContain("Extended reasoning has been disabled");

    const manifests = r.events.filter((e) => e.type === "request_input");
    expect(manifests).toHaveLength(2);
    expect(
      manifests[0]?.type === "request_input" && manifests[1]?.type === "request_input" ? manifests[0].controlsHash !== manifests[1].controlsHash : false,
    ).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives up resuming after a bounded number of truncated replies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    const cut: StreamEvent[] = [
      { kind: "text_delta", messageId: "m", text: "x" },
      { kind: "done", finishReason: "max_tokens" },
    ];
    provider.responses = [cut, cut, cut, cut, cut, cut];
    const f = makeDeps(dir, provider);
    const deps = { ...f.deps(), maxTurns: 10 };
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(provider.calls.length).toBe(4);
    expect(r.finalText).toBe("xxxx");
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not execute a tool call whose arguments were cut off, and says why", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    const execute = vi.fn(async () => ({ content: "ran" }));
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "echo",
            input: { __raw: '{"x": "unfinished' },
          },
        },
        { kind: "done", finishReason: "length" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "ok" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    deps.tools.get("echo")!.execute = execute;
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(execute).not.toHaveBeenCalled();
    const res = r.events.find((e) => e.type === "tool_result");
    expect(res && res.type === "tool_result" && res.isError).toBe(true);
    expect(res && res.type === "tool_result" && res.content).toMatch(/cut off by the output-token limit.*NOT executed/s);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("runAgent plan-only turns", () => {
  const planCall = (id: string): StreamEvent => ({
    kind: "tool_call",
    messageId: id,
    toolCall: { type: "tool_use", id, name: "plan", input: { x: "" } },
  });
  const finish: StreamEvent[] = [
    { kind: "text_delta", messageId: "m9", text: "done" },
    { kind: "done", finishReason: "stop" },
  ];

  it("nudges the model when a response carries nothing but plan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [[planCall("p1"), { kind: "done", finishReason: "tool_use" }], finish];
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    deps.tools.register(makeTool("plan", "read", "plan saved"));
    const r = await runAgent({ history: [], userText: "go" }, deps);
    const res = r.events.find((e) => e.type === "tool_result");
    expect(res && res.type === "tool_result" && res.content).toMatch(/^plan saved\n\nNote: .*same response/s);
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves plan alone when it is batched with real work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        planCall("p1"),
        {
          kind: "tool_call",
          messageId: "p1",
          toolCall: {
            type: "tool_use",
            id: "e1",
            name: "echo",
            input: { x: "" },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      finish,
    ];
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    deps.tools.register(makeTool("plan", "read", "plan saved"));
    const r = await runAgent({ history: [], userText: "go" }, deps);
    const res = r.events.find((e) => e.type === "tool_result" && e.name === "plan");
    expect(res && res.type === "tool_result" && res.content).toBe("plan saved");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("soft-stop resume (empty / unfinished plan)", () => {
  it("auto-continues once after an empty stop following tool use", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "echo",
            input: { x: "1" },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      // Empty successful stop — should resume, not idle.
      [{ kind: "done", finishReason: "stop" }],
      [
        { kind: "text_delta", messageId: "m3", text: "resumed and done" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const r = await runAgent({ history: [], userText: "go" }, f.deps());
    expect(provider.calls.length).toBe(3);
    const resumeMsg = provider.calls[2]!.messages.flatMap((m) => m.content).find((c) => c.type === "text" && c.text.includes("no visible text"));
    expect(resumeMsg).toBeTruthy();
    expect(r.finalText).toBe("resumed and done");
    rmSync(dir, { recursive: true, force: true });
  });

  it("auto-continues after a degenerate EMPTY first response (no tools, no text)", async () => {
    // A provider can return a clean finishReason:stop with zero content blocks
    // on the VERY FIRST call (no
    // tool use at all). Empty-stop resume does not require sawToolCalls, so
    // this degenerate completion slipped through as a silent blank reply to the
    // user/parent. Now it is retried (bounded) like any other empty stop.
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      // First call: completely empty successful stop — no tools, no text.
      [{ kind: "done", finishReason: "stop" }],
      // Retry produces the real answer.
      [
        { kind: "text_delta", messageId: "m2", text: "here is the answer" },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const r = await runAgent({ history: [], userText: "go" }, f.deps());
    expect(provider.calls.length).toBe(2);
    expect(r.finalText).toBe("here is the answer");
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives up gracefully when a degenerate empty response never recovers", async () => {
    // Bounded by MAX_EMPTY_STOP_RESUMES so a model that always returns empty
    // can't loop forever: after the cap we yield the (empty) turn, not spin.
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    provider.responses = [
      [{ kind: "done", finishReason: "stop" }],
      [{ kind: "done", finishReason: "stop" }],
      [{ kind: "done", finishReason: "stop" }],
      [{ kind: "done", finishReason: "stop" }],
    ];
    const f = makeDeps(dir, provider);
    const r = await runAgent({ history: [], userText: "go" }, f.deps());
    // 1 initial + MAX_EMPTY_STOP_RESUMES (2) retries = 3 calls, then give up.
    expect(provider.calls.length).toBe(3);
    expect(r.finalText).toBe("");
    rmSync(dir, { recursive: true, force: true });
  });

  it("soft-continues when plan is unfinished even if the reply looks like a done summary", async () => {
    const { planTool } = await import("@codepilot/tools/plan.js");
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    const steps = [
      { id: "1", title: "scaffold", status: "completed" as const },
      { id: "2", title: "verify physics", status: "in_progress" as const },
    ];
    const completed = [
      { id: "1", title: "scaffold", status: "completed" as const },
      { id: "2", title: "verify physics", status: "completed" as const },
    ];
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "p1",
            name: "plan",
            input: { action: "update", steps },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      [
        {
          kind: "text_delta",
          messageId: "m2",
          text: "here is the report — interface is in place.",
        },
        { kind: "done", finishReason: "stop" },
      ],
      [
        {
          kind: "tool_call",
          messageId: "m3",
          toolCall: {
            type: "tool_use",
            id: "p2",
            name: "plan",
            input: { action: "update", steps: completed },
          },
        },
        { kind: "text_delta", messageId: "m3t", text: "physics fixed." },
        { kind: "done", finishReason: "tool_use" },
      ],
      [
        { kind: "text_delta", messageId: "m4", text: "all plan steps done." },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    deps.tools.register(planTool);
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(provider.calls.length).toBe(4);
    const soft = provider.calls[2]!.messages.flatMap((m) => m.content).find((c) => c.type === "text" && c.text.includes("unfinished steps"));
    expect(soft).toBeTruthy();
    expect(r.finalText).toBe("all plan steps done.");
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not soft-continue when the assistant asks the user a question", async () => {
    const { planTool } = await import("@codepilot/tools/plan.js");
    const dir = mkdtempSync(join(tmpdir(), "agent-"));
    const provider = new MockProvider();
    const steps = [
      { id: "1", title: "scaffold", status: "completed" as const },
      { id: "2", title: "verify", status: "in_progress" as const },
    ];
    provider.responses = [
      [
        {
          kind: "tool_call",
          messageId: "m1",
          toolCall: {
            type: "tool_use",
            id: "p1",
            name: "plan",
            input: { action: "update", steps },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      [
        {
          kind: "text_delta",
          messageId: "m2",
          text: "Next, I will verify — should I use headless Chrome or a local browser?",
        },
        { kind: "done", finishReason: "stop" },
      ],
    ];
    const f = makeDeps(dir, provider);
    const deps = f.deps();
    deps.tools.register(planTool);
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(provider.calls.length).toBe(2);
    expect(r.finalText).toMatch(/should I use headless/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("helper heuristics match expected soft-stop / wait-for-user cases", () => {
    expect(looksLikeIncompleteTurn("Next, I will patch vehicle.js")).toBe(true);
    expect(looksLikeIncompleteTurn("接下来我会修物理")).toBe(true);
    expect(looksLikeIncompleteTurn("here is the report")).toBe(false);
    expect(isWaitingForUser("Should I proceed?")).toBe(true);
    expect(isWaitingForUser("请确认是否继续")).toBe(true);
    expect(isWaitingForUser("Next, I will patch vehicle.js")).toBe(false);
    expect(
      hasUnfinishedPlan([
        {
          type: "plan",
          steps: [
            { id: "1", title: "a", status: "completed" },
            { id: "2", title: "b", status: "in_progress" },
          ],
        },
      ]),
    ).toBe(true);
    expect(
      hasUnfinishedPlan([
        {
          type: "plan",
          steps: [
            { id: "1", title: "a", status: "completed" },
            { id: "2", title: "b", status: "completed" },
          ],
        },
      ]),
    ).toBe(false);
  });
});
