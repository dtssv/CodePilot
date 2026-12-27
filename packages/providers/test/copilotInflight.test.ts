// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is intentional
// Copilot token caching and inflight dedup: concurrent streams must share
// one exchange, cached tokens must be reused inside their validity window,
// and expiry must trigger re-exchange — token exchange is rate-limited by
// GitHub, so every duplication or unnecessary refresh is real cost.

import { afterEach, describe, expect, it } from "vitest";

import { CopilotProvider } from "../src/copilot.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function stubCopilot(expiresInSec = 3600): { exchanges: () => number } {
  let exchangeCount = 0;
  globalThis.fetch = (async (input: unknown, _init?: { method?: string }) => {
    const url = String(input);
    if (url.includes("api.github.com/copilot_internal")) {
      exchangeCount += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({
          token: "copilot-tok",
          expires_at: Math.floor(Date.now() / 1000) + expiresInSec,
        }),
        text: async () => "",
      };
    }
    // chat completions endpoint — SSE stream
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "text/event-stream" }),
      text: async () =>
        `${sse({
          id: "f",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "hi" },
              finish_reason: "stop",
            },
          ],
        })}data: [DONE]\n\n`,
    };
  }) as never;
  return { exchanges: () => exchangeCount };
}

async function drainStream(provider: CopilotProvider): Promise<void> {
  const events: unknown[] = [];
  for await (const ev of provider.stream({
    model: "gpt-4o",
    messages: [{ role: "user", content: "hi" }],
  } as never)) {
    events.push(ev);
  }
}

describe("copilot token caching and inflight dedup", () => {
  it("concurrent streams share one token exchange", async () => {
    const stub = stubCopilot();
    const provider = new CopilotProvider({ githubToken: "gh", maxRetries: 0 });
    await Promise.all([drainStream(provider), drainStream(provider), drainStream(provider)]);
    expect(stub.exchanges()).toBe(1);
  });

  it("a valid cached token is reused across sequential streams", async () => {
    const stub = stubCopilot();
    const provider = new CopilotProvider({ githubToken: "gh", maxRetries: 0 });
    await drainStream(provider);
    await drainStream(provider);
    expect(stub.exchanges()).toBe(1);
  });

  it("an expiring token triggers re-exchange", async () => {
    const stub = stubCopilot(30); // expires within the 60s safety margin
    const provider = new CopilotProvider({ githubToken: "gh", maxRetries: 0 });
    await drainStream(provider);
    await drainStream(provider);
    expect(stub.exchanges()).toBe(2);
  });
});
