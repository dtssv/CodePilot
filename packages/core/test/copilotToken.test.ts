// Copilot token exchange: error propagation, missing-token rejection, and
// the expires_at fallback — the wire contract the GitHub token endpoint
// actually has, plus constructor fail-fast validation.

import { afterEach, describe, expect, it } from "vitest";

import { CopilotProvider, exchangeCopilotToken } from "@codepilot/providers/copilot.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubExchange(body: unknown, ok = true, status = 200): void {
  globalThis.fetch = (async () => ({
    ok,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  })) as never;
}

describe("exchangeCopilotToken", () => {
  it("non-ok response surfaces status and a truncated body", async () => {
    stubExchange("x".repeat(500), false, 401);
    await expect(exchangeCopilotToken("gh-token", 0)).rejects.toThrow(/401/);
    try {
      await exchangeCopilotToken("gh-token", 0);
    } catch (err) {
      expect((err as Error).message.length).toBeLessThan(300);
    }
  });

  it("missing token field rejects rather than caching undefined", async () => {
    stubExchange({ expires_at: 123 });
    await expect(exchangeCopilotToken("gh-token", 0)).rejects.toThrow("missing token");
  });

  it("expires_at in seconds converts to milliseconds", async () => {
    stubExchange({ token: "t", expires_at: 2000 });
    const out = await exchangeCopilotToken("gh-token", 0);
    expect(out.expiresAt).toBe(2000 * 1000);
  });

  it("absent expires_at falls back to a 25-minute window from now", async () => {
    stubExchange({ token: "t" });
    const out = await exchangeCopilotToken("gh-token", 1_000_000);
    expect(out.expiresAt).toBe(1_000_000 + 25 * 60 * 1000);
  });
});

describe("CopilotProvider construction", () => {
  it("missing GitHub token fails fast with actionable guidance", () => {
    const saved = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      expect(() => new CopilotProvider({})).toThrow(/missing GitHub token/);
    } finally {
      if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
    }
  });

  it("explicit token overrides env and does not throw", () => {
    expect(() => new CopilotProvider({ githubToken: "explicit" })).not.toThrow();
  });
});
