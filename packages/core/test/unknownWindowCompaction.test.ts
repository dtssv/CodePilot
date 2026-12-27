// Unknown-window policy: when neither config nor the provider preset states a
// context window, proactive compaction must never fire — the generic fallback
// exists for output sizing, not for destroying large-window cache economics.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextWindowKnown } from "@codepilot/session/compactionBind.js";
import { compactionGeometry, estimateEventTokens } from "@codepilot/context/compaction.js";
import { estimateTokens } from "@codepilot/context/tokens.js";
import { createSession, getSessionsDir } from "@codepilot/session/session.js";
import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import type { Event } from "../src/types.js";

let workDir: string;
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "cp-unknown-win-"));
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("contextWindowKnown", () => {
  it("config contextWindow is authoritative", () => {
    expect(contextWindowKnown({ contextWindow: 128_000 }, "m")).toBe(true);
  });

  it("provider preset capabilities count as known", () => {
    const config = {
      provider: "p",
      providers: {
        p: { modelCapabilities: { m: { contextWindow: 1_000_000 } } },
      },
    };
    expect(contextWindowKnown(config, "m")).toBe(true);
  });

  it("nothing stated means unknown — no proactive compaction", () => {
    expect(contextWindowKnown({}, "m")).toBe(false);
    expect(contextWindowKnown({ provider: "p", providers: {} }, "m")).toBe(false);
    expect(contextWindowKnown({ provider: "p", providers: { p: { modelCapabilities: {} } } }, "m")).toBe(false);
  });

  it("zero/negative config windows do not count", () => {
    expect(contextWindowKnown({ contextWindow: 0 }, "m")).toBe(false);
  });
});

describe("compaction window classes", () => {
  it("small windows compact before the fraction trigger when output reserve binds", () => {
    const g = compactionGeometry({ window: 16_000, maxOutputTokens: 8_192 });
    expect(g.hardTrigger).toBeLessThan(16_000);
    expect(g.hardTrigger).toBeLessThanOrEqual(g.hardUsable);
  });

  it("large windows keep the fraction trigger instead of compacting at a 200k default", () => {
    const g = compactionGeometry({
      window: 1_000_000,
      maxOutputTokens: 32_000,
    });
    expect(g.hardTrigger).toBeGreaterThan(200_000);
  });

  it("large observed output lowers the trigger instead of waiting for the cap", () => {
    const typical = compactionGeometry({
      window: 128_000,
      maxOutputTokens: 64_000,
    });
    const large = compactionGeometry({
      window: 128_000,
      maxOutputTokens: 64_000,
      outputNeedTokens: 40_000,
    });
    expect(large.outputReserve).toBe(40_000);
    expect(large.hardTrigger).toBeLessThan(typical.hardTrigger);
  });
});

describe("tool-call token counting", () => {
  it("counts a tool call once when both tool_use and tool_call events exist", () => {
    const input = { path: "a.ts", content: "x".repeat(400) };
    const withBoth: Event[] = [
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "write_file", input }],
      } as Event,
      { type: "tool_call", id: "c1", name: "write_file", input } as Event,
    ];
    const messageOnly: Event[] = [withBoth[0]!];
    expect(estimateEventTokens(withBoth, estimateTokens)).toBe(estimateEventTokens(messageOnly, estimateTokens));
  });
});

describe("unknown-window session recovery", () => {
  it("does not proactively compact a large history when the window is unknown", async () => {
    const id = "unknown-window-auto";
    const lines: string[] = [];
    for (let i = 0; i < 40; i++) {
      lines.push(
        JSON.stringify({
          type: "message",
          id: `u${i}`,
          role: "user",
          content: [{ type: "text", text: `turn ${i} ${"word ".repeat(80)}` }],
        }),
      );
      lines.push(
        JSON.stringify({
          type: "message",
          id: `a${i}`,
          role: "assistant",
          content: [{ type: "text", text: `answer ${i} ${"word ".repeat(80)}` }],
        }),
      );
    }
    const dir = getSessionsDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), `${lines.join("\n")}\n`, "utf-8");
    const session = await createSession({
      cwd: workDir,
      sessionId: id,
      config: {
        provider: "openai",
        apiKey: "k",
        baseURL: "https://example.com/v1",
        model: "definitely-unlisted-model-xyz",
        smallModel: "definitely-unlisted-model-xyz",
        maxTokens: 256,
      },
    });
    const internal = session as unknown as {
      maybeCompact: (o?: { force?: boolean }) => Promise<void>;
      events: Event[];
    };
    await internal.maybeCompact();
    expect(internal.events.some((e) => e.type === "compaction")).toBe(false);
  });

  it("recovers from a provider overflow even when the window is unknown", async () => {
    class ScriptedProvider implements ChatProvider {
      readonly name = "scripted";
      defaultModel = "definitely-unlisted-model-xyz";
      smallModel = "definitely-unlisted-model-xyz";
      calls: StreamChatOptions[] = [];
      async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
        this.calls.push(opts);
        if (this.calls.length === 1) {
          yield { kind: "error", message: "context_length_exceeded" };
          return;
        }
        yield { kind: "text_delta", messageId: "m2", text: "recovered" };
        yield { kind: "done", finishReason: "stop" };
      }
    }
    const provider = new ScriptedProvider();
    const compactNow = vi.fn(async () => [
      {
        type: "compaction" as const,
        kind: "summary" as const,
        summary: "summarised",
      },
    ]);
    const deps: AgentDeps = {
      provider,
      tools: new ToolRegistry(),
      artifacts: new ArtifactStore(join(workDir, "artifacts")),
      permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
      redactText: redactSecrets,
      config: {
        provider: "openai",
        model: "definitely-unlisted-model-xyz",
      },
      cwd: workDir,
      maxTurns: 4,
      compactNow,
    };
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(compactNow).toHaveBeenCalledTimes(1);
    expect(r.finalText).toContain("recovered");
  });
});
