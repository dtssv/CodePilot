// Compaction cancellation: the summary stream honours the abort signal —
// user cancel on a foreground compaction, supersede/dispose on a background
// pre-compaction. Aborting abandons the run entirely: no fallthrough to a
// second request, no degraded summary-less application.

import { describe, expect, it } from "vitest";
import { compact } from "@codepilot/context/compaction.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";

function bigTranscript(turns: number): Event[] {
  const out: Event[] = [];
  for (let i = 0; i < turns; i++) {
    out.push({
      type: "message",
      id: `u${i}`,
      role: "user",
      content: [{ type: "text", text: "x".repeat(400) }],
    });
    out.push({
      type: "message",
      id: `a${i}`,
      role: "assistant",
      content: [{ type: "text", text: "y".repeat(400) }],
    });
  }
  return out;
}

/** A provider that records the signal it was given and emits one valid
 * structured summary, or hangs/throws per test configuration. */
function stubProvider(behavior: { onStream?: (opts: StreamChatOptions) => void; aborts?: boolean }): { provider: ChatProvider; seen: StreamChatOptions[] } {
  const seen: StreamChatOptions[] = [];
  const provider = {
    name: "stub",
    defaultModel: "stub-model",
    smallModel: "stub-small",
    stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
      seen.push(opts);
      behavior.onStream?.(opts);
      const gen = (async function* (): AsyncIterable<StreamEvent> {
        if (behavior.aborts) {
          // Simulate a provider honouring the abort: the stream throws once
          // the signal fires (parseSse abort-race shape).
          yield { kind: "error", message: "aborted" } as StreamEvent;
          return;
        }
        // A valid structured handoff so compact() accepts the summary.
        yield {
          kind: "text_delta",
          text: "## Goal\nx\n## Constraints\nx\n## Progress\nx\n## Key Decisions\nx\n## Next Steps\nx\n## Critical Context\nx",
        } as StreamEvent;
        yield { kind: "done", finishReason: "end_turn" } as StreamEvent;
      })();
      return gen;
    },
  } as unknown as ChatProvider;
  return { provider, seen };
}

describe("compaction abort signal", () => {
  it("threads the signal into the summary stream", async () => {
    const { provider, seen } = stubProvider({});
    const ac = new AbortController();
    const events = bigTranscript(30);
    const r = await compact(events, {
      contextWindow: 1_000,
      force: true,
      summariser: provider,
      summaryModel: "stub-small",
      signal: ac.signal,
      estimateTokens: (s) => Math.ceil(s.length / 4),
    });
    expect(r.summary.length).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]!.signal).toBe(ac.signal);
  });

  it("an already-aborted signal abandons the run instead of applying a degraded result", async () => {
    const { provider, seen } = stubProvider({ aborts: true });
    const ac = new AbortController();
    ac.abort();
    const events = bigTranscript(30);
    await expect(
      compact(events, {
        contextWindow: 1_000,
        force: true,
        summariser: provider,
        summaryModel: "stub-small",
        signal: ac.signal,
        estimateTokens: (s) => Math.ceil(s.length / 4),
      }),
    ).rejects.toThrow();
    // Crucially: no second fallthrough request was burned after the abort.
    expect(seen.length).toBeLessThanOrEqual(1);
  });

  it("without a signal the legacy behaviour is unchanged", async () => {
    const { provider, seen } = stubProvider({});
    const r = await compact(bigTranscript(30), {
      contextWindow: 1_000,
      force: true,
      summariser: provider,
      summaryModel: "stub-small",
      estimateTokens: (s) => Math.ceil(s.length / 4),
    });
    expect(r.summary.length).toBeGreaterThan(0);
    expect(seen[0]!.signal).toBeUndefined();
  });
});
