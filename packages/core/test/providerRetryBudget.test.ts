import { describe, expect, it } from "vitest";
import { buildSingleProvider } from "@codepilot/providers/sessionProviders.js";
import { DEFAULT_FETCH_MAX_RETRIES } from "@codepilot/providers/retry.js";
import { runAgent } from "@codepilot/agentloop/agent-run/runAgent.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";

describe("provider retry budget propagation", () => {
  it("propagates config.maxRetries to all providers and exposes defaults", () => {
    const anthropicDefault = buildSingleProvider({
      provider: "anthropic",
      apiKey: "k",
    });
    expect(anthropicDefault.maxRetries).toBe(DEFAULT_FETCH_MAX_RETRIES);

    const anthropicCustom = buildSingleProvider({
      provider: "anthropic",
      apiKey: "k",
      maxRetries: 3,
    });
    expect(anthropicCustom.maxRetries).toBe(3);

    const geminiDefault = buildSingleProvider({
      provider: "gemini",
      apiKey: "k",
    });
    expect(geminiDefault.maxRetries).toBe(DEFAULT_FETCH_MAX_RETRIES);

    const geminiCustom = buildSingleProvider({
      provider: "gemini",
      apiKey: "k",
      maxRetries: 4,
    });
    expect(geminiCustom.maxRetries).toBe(4);

    const copilotCustom = buildSingleProvider({
      provider: "copilot",
      apiKey: "k",
      maxRetries: 2,
    });
    expect(copilotCustom.maxRetries).toBe(2);

    const openaiCustom = buildSingleProvider({
      provider: "openai",
      apiKey: "k",
      maxRetries: 6,
    });
    expect(openaiCustom.maxRetries).toBe(6);
  });

  it("reports provider maxAttempts in retry events instead of hardcoded 8", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-retry-ev-"));
    try {
      const provider: ChatProvider = {
        name: "anthropic",
        defaultModel: "claude-test",
        smallModel: "claude-test",
        maxRetries: 5,
        async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
          opts.onRetry?.({
            attempt: 1,
            maxAttempts: 5,
            delayMs: 10,
            reason: "HTTP 429",
          });
          yield { kind: "text_delta", messageId: "m1", text: "ok" };
          yield { kind: "done", finishReason: "stop" };
        },
      };
      const seen: Event[] = [];
      await runAgent(
        { history: [], userText: "hi" },
        {
          cwd: dir,
          provider,
          config: { provider: "anthropic", model: "claude-test" },
          tools: new ToolRegistry(),
          permissions: new PermissionEngine({ permissionMode: "yolo" }),
          artifacts: new ArtifactStore(join(dir, "artifacts")),
          onEvent: async (e) => {
            seen.push(e);
          },
        },
      );
      const retry = seen.find((e) => e.type === "retry");
      expect(retry).toMatchObject({
        type: "retry",
        attempt: 1,
        maxAttempts: 5,
        reason: "HTTP 429",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
