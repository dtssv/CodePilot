// Mid-run context management: compact before turns + hard send budget.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { Event } from "../src/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

class ScriptedProvider implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "m";
  smallModel = "m";
  calls: StreamChatOptions[] = [];
  constructor(private readonly script: StreamEvent[][]) {}
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    const step = this.script[this.calls.length - 1] ?? [
      { kind: "text_delta", messageId: "x", text: "done" },
      { kind: "done", finishReason: "stop" },
    ];
    for (const ev of step) yield ev;
  }
}

function makeDeps(provider: ChatProvider, extra: Partial<AgentDeps> = {}): { deps: AgentDeps; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "agent-ctx-"));
  const tools = new ToolRegistry();
  tools.register({
    name: "echo",
    description: "echo",
    inputSchema: z.object({ x: z.string() }),
    permission: "read",
    async execute(input: { x: string }) {
      return { content: `echo:${input.x}` };
    },
  } as never);
  return {
    dir,
    deps: {
      provider,
      tools,
      artifacts: new ArtifactStore(join(dir, "artifacts")),
      permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
      redactText: redactSecrets,
      config: {
        provider: "openai",
        model: "gpt-4o",
        contextWindow: 8_000,
        compactionThreshold: 0.5,
      },
      cwd: dir,
      maxTurns: 4,
      ...extra,
    },
  };
}

describe("runAgent context window enforcement", () => {
  it("calls compactNow when live transcript approaches the configured window", async () => {
    const provider = new ScriptedProvider([
      [
        {
          kind: "tool_call",
          messageId: "m",
          toolCall: {
            type: "tool_use",
            id: "t1",
            name: "echo",
            input: { x: "a" },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "ok" },
        { kind: "usage", usage: { input: 5_000, output: 10 } },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const pad = (n: number) => Array.from({ length: 80 }, (_, j) => `word${n}_${j}`).join(" ");
    const history: Event[] = [];
    for (let i = 0; i < 40; i++) {
      history.push({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: pad(i) }],
      });
      history.push({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "text", text: pad(i + 100) }],
      });
    }
    const compactNow = vi.fn(async () => {
      return [
        {
          type: "compaction" as const,
          kind: "summary" as const,
          summary: "earlier work summarised",
        },
        history[history.length - 2]!,
        history[history.length - 1]!,
      ];
    });
    const { deps, dir } = makeDeps(provider, { compactNow });
    await runAgent({ history, userText: "continue" }, deps);
    expect(compactNow).toHaveBeenCalledWith({ trigger: "mid-turn" });
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps provider request bodies under the configured contextWindow", async () => {
    const provider = new ScriptedProvider([
      [
        { kind: "text_delta", messageId: "m", text: "ok" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const history: Event[] = [];
    for (let i = 0; i < 40; i++) {
      history.push({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: "x".repeat(2_000) }],
      });
      history.push({
        type: "tool_result",
        toolCallId: `t${i}`,
        name: "bash",
        content: "out\n".repeat(500),
      });
    }
    const { deps, dir } = makeDeps(provider, {
      config: {
        provider: "openai",
        model: "gpt-4o",
        contextWindow: 4_000,
        maxTokens: 256,
      },
    });
    await runAgent({ history, userText: "go" }, deps);
    expect(provider.calls.length).toBeGreaterThan(0);
    let chars = 0;
    for (const m of provider.calls[0]!.messages) {
      for (const b of m.content) {
        if (b.type === "text") chars += b.text.length;
        else if (b.type === "tool_result") chars += b.content.length;
        else chars += 200;
      }
    }
    // Hard budget ≈ 4000 - 256 - 1024 ≈ 2.7k tokens ≈ ~10k chars; stay well under 4k tokens.
    expect(Math.ceil(chars / 4)).toBeLessThan(4_000);
    rmSync(dir, { recursive: true, force: true });
  });

  it("force-compacts and retries once on a context-overflow error", async () => {
    // First stream errors with a context-overflow message; after compaction the
    // second stream succeeds. The turn must recover, not surface the error.
    const provider = new ScriptedProvider([
      [
        {
          kind: "error",
          message: "OpenAI 400: This model's maximum context length is 8192 tokens",
        },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "recovered" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const compactNow = vi.fn(async () => [
      {
        type: "compaction" as const,
        kind: "summary" as const,
        summary: "summarised",
      },
    ]);
    const { deps, dir } = makeDeps(provider, { compactNow });
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(compactNow).toHaveBeenCalledTimes(1);
    expect(provider.calls.length).toBe(2); // errored once, retried once
    expect(r.finalText).toContain("recovered");
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("compacts instead of sending a one-token request when the input leaves no usable output budget", async () => {
    // Reproduction of the empty-response loop: input estimate plus the safety
    // margin left no room for output, so the stream sent max_tokens=1 and the
    // truncation ladder replayed it as empty reasoning-only replies. The local
    // fit guard must refuse the request and let overflow recovery compact it.
    const provider = new ScriptedProvider([
      [
        { kind: "text_delta", messageId: "m", text: "recovered after compact" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const history: Event[] = [];
    for (let i = 0; i < 4; i++) {
      history.push({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: "history ".repeat(200) }],
      });
      history.push({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "text", text: "history ".repeat(200) }],
      });
    }
    const system = "token ".repeat(7_000);
    const compactNow = vi.fn(async () => [
      {
        type: "compaction" as const,
        kind: "summary" as const,
        summary: "short summary",
      },
    ]);
    const { deps, dir } = makeDeps(provider, {
      compactNow,
      systemPrompt: {
        staticPrefix: system,
        dynamicSuffix: "",
        full: system,
      },
      config: {
        provider: "openai",
        model: "gpt-4o",
        contextWindow: 8_000,
        maxTokens: 8_192,
        compactionThreshold: 0.99,
      },
    });
    const r = await runAgent({ history, userText: "go" }, deps);
    expect(compactNow).toHaveBeenCalledWith({ trigger: "overflow" });
    expect(provider.calls.length).toBe(1);
    expect(provider.calls[0]!.maxTokens).toBeGreaterThanOrEqual(1_024);
    expect(r.finalText).toContain("recovered after compact");
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("uses emergency overflow compaction when automatic compaction is disabled", async () => {
    const provider = new ScriptedProvider([
      [{ kind: "error", message: "context_length_exceeded" }],
      [
        { kind: "text_delta", messageId: "m2", text: "recovered" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const compactNow = vi.fn(async () => [
      {
        type: "compaction" as const,
        kind: "summary" as const,
        summary: "summarised",
      },
    ]);
    const { deps, dir } = makeDeps(provider, { compactNow });
    deps.config = { ...deps.config, autoCompact: false };
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(compactNow).toHaveBeenCalledTimes(1);
    expect(provider.calls.length).toBe(2);
    expect(r.finalText).toContain("recovered");
    rmSync(dir, { recursive: true, force: true });
  });

  it("shrinks overflow without compaction when emergency compaction is explicitly disabled", async () => {
    const provider = new ScriptedProvider([
      [{ kind: "error", message: "context_length_exceeded" }],
      [
        { kind: "text_delta", messageId: "m2", text: "recovered" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const compactNow = vi.fn(async () => [
      {
        type: "compaction" as const,
        kind: "summary" as const,
        summary: "summarised",
      },
    ]);
    const { deps, dir } = makeDeps(provider, { compactNow });
    deps.config = {
      ...deps.config,
      autoCompact: false,
      emergencyCompactOnOverflow: false,
    };
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(compactNow).not.toHaveBeenCalled();
    expect(provider.calls.length).toBe(2);
    expect(r.finalText).toContain("recovered");
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not loop forever if compaction fails to fix the overflow", async () => {
    // Every stream overflows. The agent applies the bounded shrink steps
    // (compact once + 3 proportional shrinks) then gives up — it must NOT
    // compact→overflow→compact endlessly. More scripted errors than steps so
    // the final attempt still overflows and surfaces the error.
    const provider = new ScriptedProvider([
      [{ kind: "error", message: "context_length_exceeded" }],
      [{ kind: "error", message: "context_length_exceeded" }],
      [{ kind: "error", message: "context_length_exceeded" }],
      [{ kind: "error", message: "context_length_exceeded" }],
      [{ kind: "error", message: "context_length_exceeded" }],
    ]);
    const compactNow = vi.fn(async () => [
      {
        type: "compaction" as const,
        kind: "summary" as const,
        summary: "summarised",
      },
    ]);
    const { deps, dir } = makeDeps(provider, { compactNow });
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(compactNow).toHaveBeenCalledTimes(1); // only one forced compaction
    expect(compactNow).toHaveBeenCalledWith({ trigger: "overflow" });
    // Bounded: compact+shrink attempts, not unbounded.
    expect(provider.calls.length).toBeLessThanOrEqual(4);
    expect(r.events.some((e) => e.type === "error")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("recovers a payload-too-large error by shrinking the body, NOT compacting", async () => {
    // A 413 size rejection is not a token overflow: the agent must shrink the
    // request body (fold tool results, drop inline images) and retry, without
    // calling compactNow. After the shrink the second stream succeeds.
    const provider = new ScriptedProvider([
      [{ kind: "error", message: "OpenAI 413: Payload Too Large" }],
      [
        { kind: "text_delta", messageId: "m2", text: "recovered" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const compactNow = vi.fn(async () => [
      {
        type: "compaction" as const,
        kind: "summary" as const,
        summary: "summarised",
      },
    ]);
    const { deps, dir } = makeDeps(provider, { compactNow });
    const r = await runAgent(
      {
        history: [],
        userText: "describe this",
        images: [{ base64: "AAAA", mediaType: "png" }],
      },
      deps,
    );
    // Payload path: no compaction, one retry, recovered.
    expect(compactNow).not.toHaveBeenCalled();
    expect(provider.calls.length).toBe(2);
    expect(r.finalText).toContain("recovered");
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    // The retried request dropped the inline image from the send view.
    const retriedMsgs = provider.calls[1]!.messages;
    const hasImage = retriedMsgs.some((m) => Array.isArray(m.content) && m.content.some((b) => (b as { type?: string }).type === "image"));
    expect(hasImage).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not loop forever on a persistent payload rejection", async () => {
    const provider = new ScriptedProvider([
      [{ kind: "error", message: "413 Request Entity Too Large" }],
      [{ kind: "error", message: "413 Request Entity Too Large" }],
      [{ kind: "error", message: "413 Request Entity Too Large" }],
      [{ kind: "error", message: "413 Request Entity Too Large" }],
      [{ kind: "error", message: "413 Request Entity Too Large" }],
    ]);
    const compactNow = vi.fn(async () => []);
    const { deps, dir } = makeDeps(provider, { compactNow });
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(compactNow).not.toHaveBeenCalled();
    // Bounded by the payload shrink ladder (3 steps) + initial attempt.
    expect(provider.calls.length).toBeLessThanOrEqual(4);
    expect(r.events.some((e) => e.type === "error")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});
