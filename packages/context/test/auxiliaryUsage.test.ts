// Auxiliary model calls report their provider usage back to the host so
// bookkeeping spend (compaction summary, title, branch summary) is not lost.

import { describe, expect, it } from "vitest";
import { compact } from "../src/compactRun.js";
import { callTitleModel } from "../src/sessionTitle.js";
import { generateBranchSummary, prepareBranchEvents } from "../src/branchSummary.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";

const SUMMARY = [
  "## Goals",
  "- x",
  "## Concepts",
  "- c",
  "## Key files",
  "- k",
  "## Errors",
  "- e",
  "## Done",
  "- d",
  "## Pending",
  "- p",
  "## Current",
  "- cur",
  "## Up next",
  "- up",
  "## Critical",
  "- crit",
].join("\n");

function history(rounds = 10): Event[] {
  const out: Event[] = [];
  for (let i = 0; i < rounds; i++) {
    out.push(
      { type: "message", id: `u${i}`, role: "user", content: [{ type: "text", text: `question ${i} ${"q".repeat(400)}` }] },
      { type: "message", id: `a${i}`, role: "assistant", content: [{ type: "text", text: `answer ${i} ${"a".repeat(400)}` }] },
    );
  }
  return out;
}

function scriptedProvider(steps: StreamEvent[][]): ChatProvider {
  let call = 0;
  return {
    name: "mock",
    defaultModel: "m",
    smallModel: "small-default",
    async *stream(_opts: StreamChatOptions) {
      const events = steps[Math.min(call++, steps.length - 1)]!;
      for (const ev of events) yield ev;
    },
  };
}

describe("auxiliary usage reporting", () => {
  it("sums summary usage across the handoff nudge retry", async () => {
    const reported: Array<{ model?: string; usage: UsageInfo }> = [];
    const provider = scriptedProvider([
      [
        { kind: "text_delta", messageId: "s", text: "prose without headings" },
        { kind: "usage", usage: { input: 100, output: 10 } },
        { kind: "done", finishReason: "stop" },
      ],
      [
        { kind: "text_delta", messageId: "s", text: SUMMARY },
        { kind: "usage", usage: { input: 40, output: 25 } },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const result = await compact(history(), {
      contextWindow: 50_000,
      keepRecentTokens: 100,
      estimateTokens: (s) => Math.ceil(s.length / 4),
      force: true,
      summariser: provider,
      summaryModel: "small-x",
      onAuxiliaryUsage: (record) => reported.push(record),
    });
    expect(reported).toHaveLength(2);
    expect(result.auxiliaryUsage).toEqual({
      model: "small-x",
      usage: { input: 140, output: 35 },
    });
  });

  it("reports title generation usage with the serving model", async () => {
    const reported: Array<{ model?: string; usage: UsageInfo }> = [];
    const provider = scriptedProvider([
      [
        { kind: "text_delta", messageId: "t", text: "Fix session accounting" },
        { kind: "usage", usage: { input: 31, output: 7, costUSD: 0.0002 } },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const title = await callTitleModel(provider, "fix the session accounting bug", "small-title", (usage, model) =>
      reported.push({ usage, ...(model ? { model } : {}) }),
    );
    expect(title).toBe("Fix session accounting");
    expect(reported).toEqual([{ model: "small-title", usage: { input: 31, output: 7, costUSD: 0.0002 } }]);
  });

  it("reports branch summary usage", async () => {
    const reported: Array<{ model?: string; usage: UsageInfo }> = [];
    const provider = scriptedProvider([
      [
        { kind: "text_delta", messageId: "b", text: "## Goal\n- explore" },
        { kind: "usage", usage: { input: 250, output: 40 } },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const prep = prepareBranchEvents(history(2), 10_000);
    const result = await generateBranchSummary(provider, prep, {
      model: "small-branch",
      onUsage: (usage, model) => reported.push({ usage, ...(model ? { model } : {}) }),
    });
    expect(result.summary).toContain("explore");
    expect(reported).toEqual([{ model: "small-branch", usage: { input: 250, output: 40 } }]);
  });
});
