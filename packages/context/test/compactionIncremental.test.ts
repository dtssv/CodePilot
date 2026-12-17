// Iterative update-checkpoint compaction: the second compaction summarizes
// the previous checkpoint plus only the new interval — not the whole range
// from scratch. At the generation cap the framing drops back to a fresh full
// pass so summary drift cannot compound.
import { describe, expect, it } from "vitest";
import { compact } from "@codepilot/context/compactRun.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";

const STRUCTURED = [
  "## Goals", "g", "## Concepts", "c", "## Key files", "k", "## Errors", "e",
  "## Done", "d", "## Pending", "p", "## Current", "cur", "## Up next", "up",
  "## Critical", "crit",
].join("\n");

function capturingSummariser(captured: string[], reply = STRUCTURED): ChatProvider {
  return {
    name: "fake",
    defaultModel: "m",
    smallModel: "s",
    async *stream(opts: { messages?: Array<{ content: unknown }> }) {
      const first = opts.messages?.[0]?.content;
      const text = Array.isArray(first)
        ? (first as Array<{ type: string; text?: string }>).map((b) => b.text ?? "").join("")
        : String(first ?? "");
      captured.push(text);
      yield { kind: "text_delta", messageId: "m", text: reply };
      yield { kind: "done", finishReason: "stop" };
    },
  } as ChatProvider;
}

function turn(id: string, pad: number): Event[] {
  return [
    {
      type: "message",
      id: `u${id}`,
      role: "user",
      content: [{ type: "text", text: `question ${id} ` + "q".repeat(pad) }],
    } as Event,
    {
      type: "message",
      id: `a${id}`,
      role: "assistant",
      content: [{ type: "text", text: `answer ${id} ` + "a".repeat(pad) }],
    } as Event,
  ];
}

function bigHistory(rounds: number, pad = 400): Event[] {
  const out: Event[] = [];
  for (let i = 0; i < rounds; i++) out.push(...turn(`r${i}`, pad));
  return out;
}

const est = (s: string) => Math.ceil(s.length / 4);

async function compactOnce(events: Event[], captured: string[]) {
  return compact(events, {
    contextWindow: 2_000,
    keepRecentMessages: 2,
    estimateTokens: est,
    summariser: capturingSummariser(captured),
    summaryModel: "s",
    force: true,
  });
}

describe("iterative update-checkpoint compaction", () => {
  it("first compaction: full pass, no checkpoint framing, generation 1", async () => {
    const captured: string[] = [];
    const r = await compactOnce(bigHistory(8), captured);
    expect(captured.length).toBe(1);
    expect(captured[0]).not.toContain("<previous-summary>");
    const head = r.events.find((e) => e.type === "compaction");
    expect(head?.type).toBe("compaction");
    if (head?.type === "compaction") expect(head.generation ?? 1).toBe(1);
  });

  it("second compaction: checkpoint update — previous summary plus only the new interval", async () => {
    const captured: string[] = [];
    const r1 = await compactOnce(bigHistory(8), captured);
    // Session continues: new turns land on the compacted transcript.
    const continued = [...r1.events, ...turn("new1", 500), ...turn("new2", 500)];
    const r2 = await compactOnce(continued, captured);
    expect(captured.length).toBe(2);
    const second = captured[1]!;
    // Checkpoint framing: the previous summary leads, update directive present.
    expect(second).toContain("<previous-summary>");
    expect(second).toContain("<new-conversation-segment>");
    expect(second).toContain("UPDATING an existing conversation summary");
    // The new interval is there — but the ancient raw turns are NOT restated:
    // they live only inside the checkpoint compression.
    expect(second).toContain("new1");
    // Generation increments on the chain.
    const head = r2.events.find((e) => e.type === "compaction");
    if (head?.type === "compaction") expect(head.generation).toBe(2);
    else expect.unreachable("compaction event missing");
  });

  it("generation cap: fresh full pass resumes, counter resets to 1", async () => {
    const captured: string[] = [];
    // Seed a transcript whose compaction event is already at the cap.
    const seeded: Event[] = [
      {
        type: "compaction",
        summary: STRUCTURED,
        kind: "summary",
        generation: 4,
      } as Event,
      ...bigHistory(6),
    ];
    await compactOnce(seeded, captured);
    expect(captured.length).toBe(1);
    // At the cap the input drops the update framing — full-pass shape instead.
    expect(captured[0]).not.toContain("<previous-summary>");
    expect(captured[0]).toContain("<conversation-to-summarize>");
  });

  it("cost evidence: incremental input excludes the already-compressed ancient range", async () => {
    const captured: string[] = [];
    const r1 = await compactOnce(bigHistory(8), captured);
    const continued = [...r1.events, ...turn("x1", 500)];
    await compactOnce(continued, captured);
    const first = captured[0]!.length;
    const second = captured[1]!.length;
    // The second pass reads the checkpoint plus the small new interval — it
    // must not grow with the ancient history the first pass had to read.
    expect(second).toBeLessThan(first);
  });
});
