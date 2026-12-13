// user_bash transcript semantics: wire conversion for the model, estimator
// exclusion for the local-only form, and replay survival through JSONL.

import { describe, expect, it } from "vitest";
import { estimateEventTokens, userBashWireText } from "@codepilot/context/geometry.js";
import { compactTranscriptToProviderMessages } from "@codepilot/agentloop/agent-messages.js";
import type { Event } from "../src/types.js";

function bashEv(over: Partial<Extract<Event, { type: "user_bash" }>> = {}): Event {
  return {
    type: "user_bash",
    command: "ls -la",
    output: "total 0\nfile.txt",
    exitCode: 0,
    cancelled: false,
    truncated: false,
    ts: 1,
    ...over,
  } as Event;
}

describe("userBashWireText", () => {
  it("renders the command with a fenced output block", () => {
    const text = userBashWireText(bashEv() as never);
    expect(text).toContain("Ran `ls -la`");
    expect(text).toContain("```");
    expect(text).toContain("file.txt");
  });

  it("marks empty output explicitly", () => {
    const text = userBashWireText(bashEv({ output: "" }) as never);
    expect(text).toContain("(no output)");
  });

  it("notes non-zero exit and cancellation", () => {
    expect(userBashWireText(bashEv({ exitCode: 3 }) as never)).toContain("(exit code 3)");
    expect(userBashWireText(bashEv({ cancelled: true, exitCode: null }) as never)).toContain(
      "(command cancelled)",
    );
  });
});

describe("user_bash provider conversion", () => {
  it("becomes a user-role note in the transcript", () => {
    const msgs = compactTranscriptToProviderMessages([bashEv()]);
    const flat = JSON.stringify(msgs);
    expect(flat).toContain("Ran `ls -la`");
    expect(flat).toContain("file.txt");
  });

  it("excluded entries never reach the model", () => {
    const msgs = compactTranscriptToProviderMessages([bashEv({ excludeFromContext: true })]);
    expect(JSON.stringify(msgs)).not.toContain("ls -la");
  });
});

describe("user_bash context estimation", () => {
  it("counts the included form and never the excluded form", () => {
    const len = (s: string) => s.length;
    const included = estimateEventTokens([bashEv()], len);
    const excluded = estimateEventTokens([bashEv({ excludeFromContext: true })], len);
    expect(included).toBeGreaterThan(0);
    expect(excluded).toBe(0);
  });
});
