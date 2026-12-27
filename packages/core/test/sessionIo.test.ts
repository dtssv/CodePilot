import { describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";
import { renderMarkdownTranscript } from "@codepilot/session-store/sessionIo.js";

function render(events: Event[]): string {
  return renderMarkdownTranscript(events, "ses_test");
}

describe("renderMarkdownTranscript", () => {
  it("renders session metadata header", () => {
    const md = render([
      {
        type: "message",
        role: "user",
        content: [],
        cwd: "/tmp/x",
        gitBranch: "main",
        version: "1.2.3",
      } as unknown as Event,
    ]);
    expect(md).toContain("# Session ses_test");
    expect(md).toContain("cwd: `/tmp/x`");
    expect(md).toContain("branch: `main`");
    expect(md).toContain("core: 1.2.3");
  });

  it("renders messages with reasoning, text, tool_use and inline tool_result blocks", () => {
    const md = render([
      {
        type: "message",
        role: "assistant",
        model: "claude-x",
        ts: 1_700_000_000_000,
        content: [
          { type: "reasoning", text: "thinking hard" },
          { type: "text", text: "visible answer" },
          {
            type: "tool_use",
            id: "t1",
            name: "bash",
            input: { command: "ls" },
          },
          {
            type: "tool_result",
            toolCallId: "t1",
            name: "bash",
            content: "x".repeat(1600),
            isError: true,
            artifactRef: "art-1",
          },
        ],
      } as unknown as Event,
    ]);
    expect(md).toContain("<details><summary>Thinking</summary>");
    expect(md).toContain("visible answer");
    expect(md).toContain("_model: claude-x_");
    expect(md).toContain("> _tool call: `bash`_");
    expect(md).toContain('"command": "ls"');
    expect(md).toContain("(error)");
    expect(md).toContain("artifact: `art-1`");
    expect(md).toContain("[...truncated 100 chars]");
  });

  it("renders standalone tool_call and tool_result events", () => {
    const md = render([
      {
        type: "tool_call",
        name: "read_file",
        input: { path: "a" },
      } as unknown as Event,
      {
        type: "tool_result",
        toolCallId: "t",
        name: "read_file",
        content: "body",
      } as unknown as Event,
    ]);
    expect(md).toContain("### Tool `read_file`");
    expect(md).toContain("### Result `read_file`");
    expect(md).toContain("body");
  });

  it("renders request token lines with cache and ttft detail", () => {
    const md = render([
      {
        type: "request",
        provider: "anthropic",
        model: "claude-x",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
        ttftMs: 100,
        durationMs: 900,
        ok: false,
      } as unknown as Event,
    ]);
    expect(md).toContain("in=10");
    expect(md).toContain("cache-read=3");
    expect(md).toContain("ttft=100ms");
    expect(md).toContain("fail");
    expect(md).toContain("anthropic/claude-x");
  });

  it("renders invocation, permission, hook, offload, plan, compaction, branch, mode and error rows", () => {
    const md = render([
      {
        type: "tool_invocation",
        name: "bash",
        phase: "finished",
        ok: false,
        durationMs: 4,
        invocation: { source: "hooks" },
        parentToolCallId: "p1",
      } as unknown as Event,
      {
        type: "permission_decision",
        tool: "bash",
        decision: "deny",
        source: "rule",
        scope: "session",
        cause: { kind: "pattern", detail: "rm" },
      } as unknown as Event,
      {
        type: "hook_execution",
        hookEvent: "PreToolUse",
        handlerType: "command",
        outcome: "block",
        durationMs: 3,
        subjectHash: "abcdef0123456789",
      } as unknown as Event,
      {
        type: "hook_rewrite",
        hook: "fmt",
        target: "bash input",
        before: "a\nb",
        after: "ab",
        truncated: true,
      } as unknown as Event,
      {
        type: "content_replacement",
        target: "tool result",
        artifactRef: "art-9",
        bytes: 42,
      } as unknown as Event,
      {
        type: "plan",
        steps: [{ id: "s1", title: "step one", status: "pending" }],
      } as unknown as Event,
      {
        type: "compaction",
        kind: "summary",
        summary: "earlier summary",
      } as unknown as Event,
      { type: "branch_summary", summary: "branch recap" } as unknown as Event,
      { type: "mode", mode: "agent" } as unknown as Event,
      { type: "error", message: "boom" } as unknown as Event,
    ]);
    expect(md).toContain("_invocation `bash` finished · hooks · parent `p1` · error · 4ms_");
    expect(md).toContain("_permission `bash` → deny · rule/session · pattern:rm_");
    expect(md).toContain("_hook PreToolUse (command) → block · 3ms · subject sha256:abcdef012345…_");
    expect(md).toContain("- before: a\\nb");
    expect(md).toContain("+ after:  ab");
    expect(md).toContain("truncated");
    expect(md).toContain("artifact `art-9` (42 bytes)");
    expect(md).toContain("`pending` **s1** — step one");
    expect(md).toContain("## Compaction (summary)");
    expect(md).toContain("## Branch summary");
    expect(md).toContain("_mode → agent_");
    expect(md).toContain("> _error:_ boom");
  });
});
