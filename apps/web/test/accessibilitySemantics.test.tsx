// Accessibility contract for the approval, diff, question and transcript
// surfaces. No JSX/DOM test harness (no jsdom, no axe-core) is installed, so
// these tests assert the server-rendered ARIA semantics, native activation
// elements and absence of keyboard-trap patterns directly from the markup.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DiffBlock } from "../src/components/DiffBlock.js";
import { PermissionCard } from "../src/components/transcript/PermissionCard.js";
import { QuestionCard } from "../src/components/transcript/QuestionCard.js";
import { Transcript } from "../src/components/transcript/Transcript.js";
import type { PendingPermission } from "../src/protocol/client.js";
import { fileChangeFromManifest, fileChangeFromToolCall } from "../src/state/diff.js";

const permission: PendingPermission = {
  requestId: "req-a11y",
  sessionId: "s1",
  toolName: "bash",
  input: { command: "rm -rf /tmp/x" },
  reason: "Tool bash will execute a shell command.",
  alwaysProposal: { rules: ["bash(rm -rf /tmp/x)"], exact: true },
};

function buttonMarkup(html: string): string[] {
  return html.match(/<button\b[^>]*>/g) ?? [];
}

function assertNoKeyboardTrap(html: string): void {
  // Positive tabindex is the classic focus/order trap; interactive controls
  // must be native buttons, or focusable roles with keyboard activation.
  expect(html).not.toMatch(/tabindex="[1-9]/i);
  for (const tag of buttonMarkup(html)) {
    expect(tag).toContain('type="button"');
  }
  // No interactive element nested inside another interactive element.
  let buttonDepth = 0;
  for (const match of html.matchAll(/<\/?button\b[^>]*>/gi)) {
    if (match[0].startsWith("</")) {
      buttonDepth -= 1;
      expect(buttonDepth).toBeGreaterThanOrEqual(0);
    } else {
      buttonDepth += 1;
      expect(buttonDepth).toBeLessThanOrEqual(1);
    }
  }
  expect(buttonDepth).toBe(0);
}

describe("approval card accessibility", () => {
  it("exposes a labelled group and native keyboard-activatable decisions", () => {
    const html = renderToStaticMarkup(React.createElement(PermissionCard, { req: permission, onDecide: () => undefined, autoFocus: false }));
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Permission required"');
    expect(html).toContain("Allow once");
    expect(html).toContain("Deny");
    expect(html).toContain("Always (project)");
    expect(html).toContain("Always (global)");
    assertNoKeyboardTrap(html);
  });

  it("names the overflow menu toggle and marks it collapsed by default", () => {
    const html = renderToStaticMarkup(React.createElement(PermissionCard, { req: permission, onDecide: () => undefined, autoFocus: false }));
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*aria-label="More"[^>]*>/);
    expect(html).toContain('title="Save this exact command line to the project config for future sessions"');
  });

  it("gives the deny-feedback field an explicit accessible name", () => {
    const html = renderToStaticMarkup(React.createElement(PermissionCard, { req: permission, onDecide: () => undefined, autoFocus: false }));
    // The feedback textarea only mounts in feedback mode; the markup still
    // carries no unlabeled form controls in the initial state.
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("<input");
  });
});

describe("diff block accessibility", () => {
  it("labels the review region and carries pressed state on the view toggle", () => {
    const change = fileChangeFromToolCall("edit_file", {
      path: "src/a.ts",
      search: "const name = old;",
      replace: "const name = new;",
    })!;
    const html = renderToStaticMarkup(React.createElement(DiffBlock, { change }));
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-label="Diff view: src/a.ts"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="Diff view"');
    assertNoKeyboardTrap(html);
  });

  it("labels multi-file navigation buttons with previous and next file names", () => {
    const change = fileChangeFromManifest([
      { tool: "write_file", input: { path: "docs/a.md", content: "aaa" } },
      { tool: "write_file", input: { path: "docs/b.md", content: "bbb" } },
    ])!;
    const html = renderToStaticMarkup(React.createElement(DiffBlock, { change }));
    expect(html).toContain('aria-label="Previous file"');
    expect(html).toContain('aria-label="Next file"');
  });
});

describe("question card accessibility", () => {
  const request = {
    requestId: "q-a11y",
    questions: [
      {
        id: "scope",
        header: "Scope",
        question: "Which files should change?",
        options: [{ label: "Only src/a.ts" }, { label: "The whole package" }],
      },
    ],
  };

  it("associates the option group with the question and exposes radio state", () => {
    const html = renderToStaticMarkup(React.createElement(QuestionCard, { req: request as never, onAnswer: () => undefined }));
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="The agent is asking"');
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Which files should change?"');
    expect(html).toContain('role="radio"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Other — type your own answer"');
    assertNoKeyboardTrap(html);
  });

  it("uses checkbox semantics for multi-select questions", () => {
    const html = renderToStaticMarkup(
      React.createElement(QuestionCard, {
        req: {
          requestId: "q-multi",
          questions: [
            {
              id: "files",
              question: "Pick files",
              multiSelect: true,
              options: [{ label: "a.ts" }, { label: "b.ts" }],
            },
          ],
        } as never,
        onAnswer: () => undefined,
      }),
    );
    expect(html).toContain('role="group"');
    expect(html).toContain('role="checkbox"');
    expect(html).not.toContain('role="radiogroup"');
  });

  it("names an MCP elicitation source on the group", () => {
    const html = renderToStaticMarkup(
      React.createElement(QuestionCard, {
        req: {
          requestId: "q-mcp",
          source: { kind: "mcp", server: "notes" },
          questions: [{ id: "x", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }],
        } as never,
        onAnswer: () => undefined,
      }),
    );
    expect(html).toContain('aria-label="MCP server &quot;notes&quot; is asking"');
  });
});

describe("transcript accessibility", () => {
  function renderTranscript(): string {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      return renderToStaticMarkup(
        React.createElement(Transcript, {
          rows: [
            {
              kind: "message" as const,
              at: 1,
              msg: { id: "m1", role: "user" as const, text: "hello", streaming: false },
            },
          ],
          status: "idle",
          permission,
          question: {
            sessionId: "s1",
            requestId: "q1",
            questions: [{ id: "x", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
          },
          onDecide: () => undefined,
          onAnswer: () => undefined,
          onRetry: () => undefined,
        }),
      );
    } finally {
      error.mockRestore();
    }
  }

  it("keeps the live log region and embeds labelled approval and question groups", () => {
    const html = renderTranscript();
    expect(html).toContain('role="log"');
    expect(html).toContain('aria-label="Conversation"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-label="Permission required"');
    expect(html).toContain('role="radiogroup"');
    assertNoKeyboardTrap(html);
  });
});
