// renderEventText plain-stream contract: the machine-parseable stderr shape
// scripted consumers see in pipes/CI (no ANSI, one bracketed line per event).

import { describe, expect, it } from "vitest";

import { renderEventText, resolveGoalFlags, resolveRunFlags } from "../src/cli/cliRunShared.js";

function mockStream() {
  let buf = "";
  return {
    stream: {
      write(s: string) {
        buf += s;
        return true;
      },
    } as never,
    read: () => buf,
  };
}

describe("renderEventText plain stream", () => {
  it("message_delta text passes through raw", () => {
    const { stream, read } = mockStream();
    renderEventText(
      {
        type: "message_delta",
        delta: { type: "text", text: "hello" },
      } as never,
      stream,
    );
    expect(read()).toBe("hello");
  });

  it("assistant message renders text blocks unless skipped", () => {
    const { stream, read } = mockStream();
    const ev = {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "answer" }],
    };
    renderEventText(ev as never, stream);
    expect(read()).toBe("answer");
  });

  it("skipMessageText suppresses assistant text", () => {
    const { stream, read } = mockStream();
    const ev = {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "answer" }],
    };
    renderEventText(ev as never, stream, true);
    expect(read()).toBe("");
  });

  it("tool_result marks errors and truncates long content", () => {
    const { stream, read } = mockStream();
    renderEventText({ type: "tool_result", isError: true, content: "x".repeat(500) } as never, stream);
    const out = read();
    expect(out).toContain("[result error]");
    expect(out.length).toBeLessThan(450);
    expect(out).toContain("…");
  });

  it("usage line omits cost when undefined and formats when present", () => {
    const a = mockStream();
    renderEventText({ type: "usage", usage: { input: 10, output: 5 } } as never, a.stream);
    expect(a.read()).toBe("[usage] in=10 out=5\n");
    const b = mockStream();
    renderEventText(
      {
        type: "usage",
        usage: { input: 10, output: 5, costUSD: 0.012345 },
      } as never,
      b.stream,
    );
    expect(b.read()).toContain("cost=$0.0123");
  });

  it("error events carry the recoverable marker", () => {
    const { stream, read } = mockStream();
    renderEventText({ type: "error", recoverable: true, message: "boom" } as never, stream);
    expect(read()).toContain("[error recoverable] boom");
  });

  it("retry rounds the delay to whole seconds", () => {
    const { stream, read } = mockStream();
    renderEventText(
      {
        type: "retry",
        attempt: 2,
        maxAttempts: 4,
        reason: "rate limit",
        delayMs: 1500,
      } as never,
      stream,
    );
    expect(read()).toContain("[retry 2/4]");
    expect(read()).toContain("2s");
  });

  it("team_message renders direction and truncates", () => {
    const { stream, read } = mockStream();
    renderEventText({ type: "team_message", from: "a", to: "b", content: "hi" } as never, stream);
    expect(read()).toContain("a → b: hi");
  });

  it("compaction kind selects the archived label for micro-folds", () => {
    const { stream, read } = mockStream();
    renderEventText({ type: "compaction", kind: "micro-fold", summary: "folded" } as never, stream);
    expect(read()).toContain("[archived] folded");
  });
});

it("tool_call renders name and json input", () => {
  const { stream, read } = mockStream();
  renderEventText({ type: "tool_call", name: "bash", input: { command: "ls" } } as never, stream);
  expect(read()).toContain("[tool:bash]");
  expect(read()).toContain('"command":"ls"');
});

it("status renders its bracketed form", () => {
  const { stream, read } = mockStream();
  renderEventText({ type: "status", status: "thinking" } as never, stream);
  expect(read()).toContain("[status:thinking]");
});

it("plan renders step id:status pairs", () => {
  const { stream, read } = mockStream();
  renderEventText(
    {
      type: "plan",
      steps: [
        { id: "1", status: "done" },
        { id: "2", status: "pending" },
      ],
    } as never,
    stream,
  );
  expect(read()).toContain("1:done, 2:pending");
});

it("non-micro-fold compaction uses the compaction label", () => {
  const { stream, read } = mockStream();
  renderEventText({ type: "compaction", kind: "auto", summary: "summarized" } as never, stream);
  expect(read()).toContain("[compaction] summarized");
});

it("team_message without kind falls back to msg", () => {
  const { stream, read } = mockStream();
  renderEventText({ type: "team_message", from: "a", to: "b", content: "hi" } as never, stream);
  expect(read()).toContain("[team:msg]");
});

it("tool_result success has no error marker", () => {
  const { stream, read } = mockStream();
  renderEventText({ type: "tool_result", isError: false, content: "ok" } as never, stream);
  expect(read()).toContain("[result] ok");
  expect(read()).not.toContain("error");
});

describe("resolveGoalFlags", () => {
  it("max-rounds and max-stalls parse numeric strings", () => {
    const out = resolveGoalFlags({ "max-rounds": "8", "max-stalls": "3" });
    expect(out.maxRounds).toBe(8);
    expect(out.maxStalls).toBe(3);
  });

  it("non-numeric values drop to undefined rather than NaN", () => {
    const out = resolveGoalFlags({ "max-rounds": "soon" });
    expect(out.maxRounds).toBeUndefined();
  });

  it("inherits run-flag resolution", () => {
    const out = resolveGoalFlags({ yolo: true });
    expect(out.yolo).toBe(true);
  });

  it("interactive TTY sessions default to ask mode", () => {
    const desc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      configurable: true,
    });
    try {
      expect(resolveRunFlags({}).permissionMode).toBe("ask");
    } finally {
      if (desc) Object.defineProperty(process.stdin, "isTTY", desc);
    }
  });
});
