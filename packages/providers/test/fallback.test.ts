import { describe, expect, it } from "vitest";
import { FallbackProvider } from "../src/fallback.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";

/** A stub provider that records the options it was called with, then either
 * fails pre-content or completes. */
function stubProvider(opts: { name: string; defaultModel: string; failWith?: string }): { provider: ChatProvider; calls: StreamChatOptions[] } {
  const calls: StreamChatOptions[] = [];
  const provider: ChatProvider = {
    name: opts.name,
    defaultModel: opts.defaultModel,
    smallModel: opts.defaultModel,
    async *stream(o: StreamChatOptions): AsyncIterable<StreamEvent> {
      calls.push(o);
      if (opts.failWith) {
        yield { kind: "error", message: opts.failWith };
        return;
      }
      yield { kind: "text_delta", messageId: "m1", text: "ok" };
      yield { kind: "done", finishReason: "stop" };
    },
  };
  return { provider, calls };
}

async function drain(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

describe("FallbackProvider structured failure metadata", () => {
  it("cascades an otherwise unclassifiable error when the provider marks it transient", async () => {
    const primaryCalls: StreamChatOptions[] = [];
    const primary: ChatProvider = {
      name: "primary",
      defaultModel: "p",
      smallModel: "p",
      async *stream(o: StreamChatOptions): AsyncIterable<StreamEvent> {
        primaryCalls.push(o);
        yield {
          kind: "error",
          message: "upstream temporarily broken",
          failureKind: "transient",
        };
      },
    };
    const backup = stubProvider({ name: "backup", defaultModel: "b" });
    const fb = new FallbackProvider([primary, backup.provider]);

    const events = await drain(fb.stream({ model: "p", messages: [] }));

    expect(events.some((e) => e.kind === "provider_failover")).toBe(true);
    expect(backup.calls).toHaveLength(1);
    expect(events.some((e) => e.kind === "done")).toBe(true);
  });

  it("does not cascade an unclassifiable error marked fatal", async () => {
    const primary: ChatProvider = {
      name: "primary",
      defaultModel: "p",
      smallModel: "p",
      async *stream(): AsyncIterable<StreamEvent> {
        yield {
          kind: "error",
          message: "mystery failure",
          failureKind: "fatal",
        };
      },
    };
    const backup = stubProvider({ name: "backup", defaultModel: "b" });
    const fb = new FallbackProvider([primary, backup.provider]);

    const events = await drain(fb.stream({ model: "p", messages: [] }));

    expect(events.some((e) => e.kind === "provider_failover")).toBe(false);
    expect(backup.calls).toHaveLength(0);
  });
});

describe("FallbackProvider model retargeting", () => {
  it("re-writes the requested model to the fallback provider's default on failover", async () => {
    const primary = stubProvider({
      name: "anthropic",
      defaultModel: "claude-sonnet-4-5",
      failWith: "429 rate limit exceeded",
    });
    const backup = stubProvider({ name: "openai", defaultModel: "gpt-5.2" });
    const fb = new FallbackProvider([primary.provider, backup.provider]);

    const events = await drain(fb.stream({ model: "claude-sonnet-4-5", messages: [] }));

    expect(events.some((e) => e.kind === "provider_failover")).toBe(true);
    // Primary got the requested model verbatim…
    expect(primary.calls[0]!.model).toBe("claude-sonnet-4-5");
    // …but the failover attempt re-targets to the backup's own default model —
    // replaying a claude-* id against an OpenAI endpoint would 400.
    expect(backup.calls[0]!.model).toBe("gpt-5.2");
  });
});
