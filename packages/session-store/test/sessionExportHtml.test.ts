// HTML export: self-contained artifact, XSS-safe rendering of untrusted
// session content, markdown-lite fidelity.

import { describe, expect, it } from "vitest";
import { renderHtmlTranscript } from "../src/sessionExportHtml.js";
import type { Event } from "../src/types.js";

function sampleEvents(): Event[] {
  return [
    {
      type: "message",
      id: "m0",
      role: "user",
      cwd: "/repo",
      gitBranch: "main",
      ts: 1700000000000,
      content: [
        {
          type: "text",
          text: "Fix the **parser** bug\n\n- step one\n- step two\n\n```ts\nconst x = 1;\n```",
        },
      ],
    },
    {
      type: "message",
      id: "m1",
      role: "assistant",
      model: "claude-test",
      ts: 1700000001000,
      content: [
        { type: "reasoning", text: "let me think about this" },
        {
          type: "text",
          text: "Here is the fix. See [docs](https://example.com).",
        },
        {
          type: "tool_use",
          id: "t1",
          name: "bash",
          input: { command: "ls -la" },
        },
        {
          type: "tool_result",
          toolCallId: "t1",
          content: "total 42\ndrwxr-xr-x",
        },
      ],
    },
  ];
}

describe("renderHtmlTranscript", () => {
  it("produces a self-contained document with no external resources", () => {
    const html = renderHtmlTranscript(sampleEvents(), "sess-1");
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<style>");
    expect(html).not.toMatch(/<(script|link)\b/);
    expect(html).not.toMatch(/src=["']https?:/);
    expect(html).not.toMatch(/href=["']\//);
  });

  it("escapes untrusted content — no HTML/JS injection survives", () => {
    const evil: Event[] = [
      {
        type: "message",
        id: "x",
        role: "user",
        content: [
          {
            type: "text",
            text: "<script>alert(1)</script><img src=x onerror=alert(2)>",
          },
        ],
      },
      {
        type: "message",
        id: "y",
        role: "assistant",
        content: [
          {
            type: "tool_result",
            toolCallId: "t",
            content: "</pre><script>alert(3)</script>",
          },
        ],
      },
    ];
    const html = renderHtmlTranscript(evil, "s");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
    // The escaped text harmlessly contains the literal string; what must not
    // exist is a live <img tag carrying the handler.
    expect(html).not.toMatch(/<img\b/);
  });

  it("never emits javascript: links even when the markdown names one", () => {
    const evil: Event[] = [
      {
        type: "message",
        id: "x",
        role: "assistant",
        content: [{ type: "text", text: "[click](javascript:alert(1))" }],
      },
    ];
    const html = renderHtmlTranscript(evil, "s");
    // The literal text may render harmlessly; no live anchor may be created.
    expect(html).not.toMatch(/<a href=["']javascript:/);
    expect(html).not.toContain("<a href");
  });

  it("renders markdown-lite: bold, lists, code blocks, https links", () => {
    const html = renderHtmlTranscript(sampleEvents(), "s");
    expect(html).toContain("<strong>parser</strong>");
    expect(html).toContain("<li>step one</li>");
    expect(html).toContain('<pre class="code">');
    expect(html).toContain("const x = 1;");
    expect(html).toContain('<a href="https://example.com"');
  });

  it("mirrors the markdown exporter structure: thinking/tool IO collapsible, truncation at 1500", () => {
    const events = sampleEvents();
    (
      events[1] as {
        content: Array<{ type: string; toolCallId?: string; content?: string }>;
      }
    ).content.push({
      type: "tool_result",
      toolCallId: "t2",
      content: "z".repeat(2000),
    });
    const html = renderHtmlTranscript(events, "s");
    expect(html).toContain('<details class="thinking">');
    expect(html).toContain("tool call: bash");
    expect(html).toContain("[...truncated 500 chars]");
  });

  it("strips ANSI escapes from tool output", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "a",
        role: "assistant",
        content: [
          {
            type: "tool_result",
            toolCallId: "t",
            content: "\x1b[32mgreen\x1b[0m plain",
          },
        ],
      },
    ];
    const html = renderHtmlTranscript(events, "s");
    expect(html).not.toContain("\x1b");
    expect(html).toContain("green plain");
  });

  it("digits inside restored code are not eaten by the inline restore pass", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "a",
        role: "assistant",
        content: [
          {
            type: "text",
            text: "use `x` then `y`\n\n```\nconst v1 = 0; const v2 = 1;\n```",
          },
        ],
      },
    ];
    const html = renderHtmlTranscript(events, "s");
    expect(html).toContain("const v1 = 0; const v2 = 1;");
    expect(html).not.toContain("\x00");
  });

  it("does not reinterpret markdown inside fenced code blocks", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "a",
        role: "assistant",
        content: [{ type: "text", text: "```\n**not bold** `not inline`\n```" }],
      },
    ];
    const html = renderHtmlTranscript(events, "s");
    expect(html).not.toContain("<strong>not bold</strong>");
    expect(html).toContain("**not bold**");
  });
});
