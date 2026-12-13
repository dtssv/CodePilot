import { describe, expect, it } from "vitest";
import { buildLiveContext } from "@codepilot/agentloop/agent-convergence.js";
import { didMutateWorkspace } from "@codepilot/agentloop/agent-tools.js";
import { compact } from "@codepilot/context/compaction.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";

describe("convergence and doom-loop guards", () => {
  it("didMutateWorkspace ignores read-only bash and failed atomic writes", () => {
    expect(didMutateWorkspace("bash", "execute", { command: "sed -n '1,20p' foo.ts" }, false)).toBe(false);
    expect(didMutateWorkspace("bash", "execute", { command: "grep -n foo bar.ts" }, false)).toBe(false);
    expect(didMutateWorkspace("bash", "execute", { command: "rm -f tmp.txt" }, false)).toBe(true);
    expect(didMutateWorkspace("edit_file", "write", { path: "a.ts" }, true)).toBe(false);
    expect(didMutateWorkspace("edit_file", "write", { path: "a.ts" }, false)).toBe(true);
    expect(didMutateWorkspace("read_file", "read", { path: "a.ts" }, false)).toBe(false);
  });

  it("PLAN_STALL_NOTICE prompts updating plan instead of forbidding turn close", () => {
    const ctx = buildLiveContext(
      [{ type: "plan", steps: [{ id: "1", title: "step", status: "in_progress" }] }],
      [],
      { planStalled: true },
    );
    expect(ctx).toContain("<plan_stall>");
    expect(ctx).toMatch(/mark it completed/i);
    expect(ctx).not.toMatch(/Do not close the turn/i);
  });

  it("cache-friendly compaction sends prefix + trailing user prompt and falls back on error", async () => {
    const events: Event[] = [];
    for (let i = 0; i < 12; i++) {
      events.push({ type: "message", id: `u${i}`, role: "user", content: [{ type: "text", text: `q${i} ${"x".repeat(400)}` }] });
      events.push({ type: "message", id: `a${i}`, role: "assistant", content: [{ type: "text", text: `r${i} ${"y".repeat(400)}` }] });
    }

    const calls: StreamChatOptions[] = [];
    const provider: ChatProvider = {
      name: "mock",
      defaultModel: "m",
      smallModel: "m",
      async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
        calls.push(opts);
        if (calls.length === 1) {
          yield { kind: "error", message: "context_length_exceeded" };
          return;
        }
        yield { kind: "text_delta", messageId: "s1", text: "## Goals\nshort\n\n## Concepts\n- (none)\n\n## Key files\n- (none)\n\n## Errors\n- (none)\n\n## Done\n- (none)\n\n## Pending\n- (none)\n\n## Current\n- (none)" };
        yield { kind: "done", finishReason: "stop" };
      },
    };

    const res = await compact(events, {
      contextWindow: 500,
      force: true,
      summariser: provider,
      summaryModel: "m",
      cacheFriendlyPrefix: {
        messages: [{ role: "user", content: [{ type: "text", text: "cached-prefix" }] }],
        systemPromptBlocks: ["static", "stable"],
        promptCacheKey: "sess-1",
        cacheControl: true,
      },
    });

    expect(calls.length).toBe(2);
    expect(calls[0]?.toolChoice).toBe("none");
    expect(calls[0]?.systemPromptBlocks).toEqual(["static", "stable"]);
    expect(calls[0]?.promptCacheKey).toBe("sess-1");
    expect(calls[0]?.messages.length).toBe(2);
    expect(calls[1]?.toolChoice).toBe("none");
    expect(res.summary).toContain("## Goals");
  });
});
