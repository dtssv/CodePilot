import { buildProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import { compact } from "@codepilot/context/compaction.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";

// Cache-economics measurement: the summariser request must reuse the main
// conversation's rendered messages verbatim so the provider's prompt cache
// (implicit prefix caching, or Anthropic's explicit breakpoints) is warm from
// the turn that just ran. The overlap ratio measured here is the cache-hit
// proxy: implicit caching keys on exact token-prefix match.

function makeEvents(turns = 8): Event[] {
  const events: Event[] = [];
  for (let i = 0; i < turns; i++) {
    events.push({
      type: "message",
      id: `u${i}`,
      role: "user",
      content: [{ type: "text", text: `turn ${i} question ${"word ".repeat(220)}` }],
    });
    events.push({
      type: "message",
      id: `a${i}`,
      role: "assistant",
      content: [{ type: "text", text: `turn ${i} answer ${"reply ".repeat(220)}` }],
    });
  }
  return events;
}

const SUMMARY_TEXT =
  "## Goals\n- x\n\n## Concepts\n- (none)\n\n## Key files\n- (none)\n\n## Errors\n- (none)\n\n## Done\n- (none)\n\n## Pending\n- (none)\n\n## Current\n- (none)\n\n## Up next\n- (none)\n\n## Critical\n- (none)";

function captureProvider(): ChatProvider & { captured: StreamChatOptions[] } {
  const captured: StreamChatOptions[] = [];
  return {
    name: "mock",
    defaultModel: "m",
    smallModel: "m",
    captured,
    async *stream(opts: StreamChatOptions) {
      captured.push(opts);
      yield {
        kind: "text_delta",
        messageId: "s",
        text: SUMMARY_TEXT,
      } as StreamEvent;
      yield { kind: "done", finishReason: "stop" } as StreamEvent;
    },
  } as ChatProvider & { captured: StreamChatOptions[] };
}

type WireMessage = { role: string; content: unknown };

function flatten(messages: readonly WireMessage[]): string {
  // Serialize role+text in order; tool use/result shapes reduce to JSON.
  return messages
    .map((m) => {
      const parts = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content) }];
      const body = parts
        .map((c) => {
          const b = c as Record<string, unknown>;
          return b.type === "text" ? String(b.text ?? "") : JSON.stringify(b);
        })
        .join("");
      return `${m.role}\n${body}\n`;
    })
    .join("\x00");
}

function sharedPrefixBytes(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

describe("compaction cache economics measurement", () => {
  it("cache-friendly summariser request reuses the main-conversation prefix verbatim", async () => {
    const events = makeEvents();
    // What the main conversation would send for these events — the same
    // rendering entry the session uses on its own turns.
    const mainWire = buildProviderMessages(events, [], "", undefined, {});
    const mainFlat = flatten(mainWire as unknown as WireMessage[]);

    const provider = captureProvider();
    await compact(events, {
      contextWindow: 400,
      force: true,
      summariser: provider,
      summaryModel: "m",
      cacheFriendlyPrefix: {
        messages: mainWire,
        systemPrompt: "static-system\n\nstable-context",
        systemPromptBlocks: ["static-system", "stable-context"],
        promptCacheKey: "sess-measure",
        cacheControl: true,
      },
    });

    expect(provider.captured.length).toBe(1);
    const req = provider.captured[0]!;
    const reqFlat = flatten(req.messages as unknown as WireMessage[]);
    const overlap = sharedPrefixBytes(mainFlat, reqFlat);
    const ratio = overlap / reqFlat.length;

    // The invariant: the ENTIRE main-conversation prompt is a verbatim prefix
    // of the summariser request — every warm byte is reused, only the trailing
    // instruction turn is new full-price content.
    console.log(
      `[measurement] cache-friendly: overlap=${overlap}B of request=${reqFlat.length}B ` + `(main=${mainFlat.length}B) ratio=${(ratio * 100).toFixed(1)}%`,
    );
    expect(overlap).toBe(mainFlat.length);
    expect(ratio).toBeGreaterThan(0.8);
    expect(req.systemPrompt).toBe("static-system\n\nstable-context");
    expect(req.systemPromptBlocks).toEqual(["static-system", "stable-context"]);
    expect(req.promptCacheKey).toBe("sess-measure");
  });

  it("without a supplied prefix the summariser still replays the conversation rather than a fresh envelope", async () => {
    const events = makeEvents();
    const mainWire = buildProviderMessages(events, [], "", undefined, {});
    const mainFlat = flatten(mainWire as unknown as WireMessage[]);

    const provider = captureProvider();
    await compact(events, {
      contextWindow: 400,
      force: true,
      summariser: provider,
      summaryModel: "m",
    });

    expect(provider.captured.length).toBe(1);
    const req = provider.captured[0]!;
    const reqFlat = flatten(req.messages as unknown as WireMessage[]);
    const overlap = sharedPrefixBytes(mainFlat, reqFlat);
    expect(req.messages.length).toBeGreaterThan(1);
    expect(overlap).toBeGreaterThan(0);
    expect(reqFlat).not.toContain("conversation-to-summarize");
  });

  it("consecutive summariser calls share the verbatim prefix as the tail grows", async () => {
    const events = makeEvents();
    const provider = captureProvider();

    const prefix1 = buildProviderMessages(events, [], "", undefined, {});
    await compact(events, {
      contextWindow: 400,
      force: true,
      summariser: provider,
      summaryModel: "m",
      cacheFriendlyPrefix: { messages: prefix1, promptCacheKey: "sess" },
    });

    // A turn later: two more events appended — the prefix is append-only.
    const grown: Event[] = [
      ...events,
      {
        type: "message",
        id: "u8",
        role: "user",
        content: [{ type: "text", text: "one more question" }],
      },
      {
        type: "message",
        id: "a8",
        role: "assistant",
        content: [{ type: "text", text: "one more answer" }],
      },
    ];
    const prefix2 = buildProviderMessages(grown, [], "", undefined, {});
    await compact(grown, {
      contextWindow: 400,
      force: true,
      summariser: provider,
      summaryModel: "m",
      cacheFriendlyPrefix: { messages: prefix2, promptCacheKey: "sess" },
    });

    expect(provider.captured.length).toBe(2);
    const flat1 = flatten(provider.captured[0]!.messages as unknown as WireMessage[]);
    const flat2 = flatten(provider.captured[1]!.messages as unknown as WireMessage[]);
    const overlap = sharedPrefixBytes(flat1, flat2);
    const ratio = overlap / flat1.length;
    console.log(`[measurement] consecutive: call1=${flat1.length}B shared-prefix=${overlap}B ratio=${(ratio * 100).toFixed(1)}%`);
    // Everything of the first call except its trailing instruction turn is a
    // verbatim prefix of the second — implicit caching re-runs none of it.
    const conversationOnly1 = flatten(prefix1 as unknown as WireMessage[]);
    expect(overlap).toBeGreaterThanOrEqual(conversationOnly1.length);
    expect(ratio).toBeGreaterThan(0.7);
  });
});
