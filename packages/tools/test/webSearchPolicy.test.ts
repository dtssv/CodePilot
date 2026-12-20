// web_search provider policy: deterministic failover, workspace cooldown,
// session affinity, and cost/privacy metadata visible to callers.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectStatePath } from "@codepilot/paths/projectState.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";
import {
  activeSearchCooldowns,
  recordSearchFailure,
  SearchProviderError,
  webSearchTool,
} from "@codepilot/tools/web_search.js";

let cwd = "";
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "cp-search-policy-"));
  for (const key of ["BRAVE_API_KEY", "SERPER_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CSE_ID"]) {
    vi.stubEnv(key, "");
  }
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function ctx(sessionId: string): ToolContext {
  return {
    cwd,
    sessionId,
    artifact: async () => "art_x",
    readArtifact: async () => "",
    sandbox: resolveSandbox({ mode: "off" }, cwd),
    config: {},
  };
}

function keyedEnv(): void {
  vi.stubEnv("BRAVE_API_KEY", "bk");
  vi.stubEnv("SERPER_API_KEY", "sk");
}

function keyedFirstCtx(sessionId: string): ToolContext {
  return {
    ...ctx(sessionId),
    config: { webSearch: { strategy: "keyed-first" } },
  };
}

describe("web_search provider policy", () => {

  it("applies the cooldown matrix for 429, 402, keyless exhaustion, and exponential 5xx backoff", async () => {
    const base = 1_000_000;
    const brave = { provider: "brave" as const, apiKey: "bk" };
    await recordSearchFailure(
      cwd,
      brave,
      new SearchProviderError("HTTP 429", { status: 429, retryAfterMs: 42_000 }),
      base,
    );
    let rows = await activeSearchCooldowns(cwd, [brave], base + 1);
    expect([...rows.values()][0]).toMatchObject({ kind: "rate-limit", until: base + 42_000 });

    const serperQuota = { provider: "serper" as const, apiKey: "sk" };
    await recordSearchFailure(cwd, serperQuota, new SearchProviderError("HTTP 402", { status: 402 }), base);
    rows = await activeSearchCooldowns(cwd, [serperQuota], base + 1);
    expect([...rows.values()][0]).toMatchObject({ kind: "quota", until: base + 15 * 60 * 1000 });

    const keyless = { provider: "duckduckgo" as const };
    await recordSearchFailure(cwd, keyless, new Error("DuckDuckGo returned no parseable results; Bing returned no parseable results"), base);
    rows = await activeSearchCooldowns(cwd, [keyless], base + 1);
    expect([...rows.values()][0]).toMatchObject({ kind: "keyless-exhaustion", until: base + 15 * 60 * 1000 });

    const serperServer = { provider: "serper" as const, apiKey: "server-key" };
    await recordSearchFailure(cwd, serperServer, new SearchProviderError("HTTP 500", { status: 500 }), base);
    await recordSearchFailure(cwd, serperServer, new SearchProviderError("HTTP 500", { status: 500 }), base + 1000);
    rows = await activeSearchCooldowns(cwd, [serperServer], base + 1001);
    expect([...rows.values()][0]).toMatchObject({
      kind: "server",
      failures: 2,
      until: base + 1000 + 60_000,
    });
  });

  it("auto mode falls forward on keyed 401 and then cooldown-skips the invalid credential", async () => {
    keyedEnv();
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const host = new URL(url).hostname;
      hosts.push(host);
      if (host === "api.search.brave.com") return new Response("bad key", { status: 401 });
      return new Response(
        JSON.stringify({ organic: [{ title: "S", link: "https://s.io", snippet: "snip" }] }),
        { status: 200 },
      );
    });
    const first = await webSearchTool.execute({ query: "q" }, keyedFirstCtx("auth-one"));
    expect(first.isError).toBeFalsy();
    expect(hosts).toEqual(["api.search.brave.com", "google.serper.dev"]);
    expect(first.structuredContent).toMatchObject({
      search: { fallback: [{ provider: "brave", reason: "auth" }] },
    });

    hosts.length = 0;
    const second = await webSearchTool.execute({ query: "q2" }, keyedFirstCtx("auth-two"));
    expect(second.isError).toBeFalsy();
    expect(hosts).toEqual(["google.serper.dev"]);
    expect(second.structuredContent).toMatchObject({
      search: { cooldownSkips: [{ provider: "brave", kind: "auth" }] },
    });
  });


  it("auto defaults to the keyless/free path before spending keyed quota", async () => {
    keyedEnv();
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const host = new URL(url).hostname;
      hosts.push(host);
      if (host === "html.duckduckgo.com" || host === "www.bing.com") {
        return new Response("blocked", { status: 403 });
      }
      return new Response(
        JSON.stringify({ web: { results: [{ title: "B", url: "https://b.io", description: "d" }] } }),
        { status: 200 },
      );
    });

    const r = await webSearchTool.execute({ query: "q" }, ctx("free-first"));
    expect(r.isError).toBeFalsy();
    expect(hosts).toEqual(["html.duckduckgo.com", "www.bing.com", "api.search.brave.com"]);
    expect(r.structuredContent).toMatchObject({
      search: {
        provider: "brave",
        fallback: [{ provider: "duckduckgo", reason: "keyless-exhaustion" }],
      },
    });
  });


  it("auto uses a configured custom endpoint in the deterministic chain before keyed quota", async () => {
    keyedEnv();
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const host = new URL(url).hostname;
      hosts.push(host);
      if (host === "html.duckduckgo.com" || host === "www.bing.com") {
        return new Response("blocked", { status: 403 });
      }
      if (host === "search.internal.example") {
        return new Response("custom unavailable", { status: 503 });
      }
      return new Response(
        JSON.stringify({ web: { results: [{ title: "B", url: "https://b.io", description: "d" }] } }),
        { status: 200 },
      );
    });

    const r = await webSearchTool.execute(
      { query: "q" },
      {
        ...ctx("custom-auto"),
        config: {
          webSearch: {
            custom: { url: "https://search.internal.example/search?q={query}" },
          },
        },
      },
    );
    expect(r.isError).toBeFalsy();
    expect(hosts).toEqual([
      "html.duckduckgo.com",
      "www.bing.com",
      "search.internal.example",
      "api.search.brave.com",
    ]);
    expect(r.structuredContent).toMatchObject({
      search: {
        provider: "brave",
        fallback: [
          { provider: "duckduckgo", reason: "keyless-exhaustion" },
          { provider: "custom", reason: "server" },
        ],
      },
    });
  });


  it("a custom-template key is not reused as a Brave credential in auto mode", async () => {
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const host = new URL(url).hostname;
      hosts.push(host);
      if (host === "html.duckduckgo.com" || host === "www.bing.com") {
        return new Response("blocked", { status: 403 });
      }
      if (host === "search.internal.example") {
        return new Response("custom unavailable", { status: 503 });
      }
      return new Response(
        JSON.stringify({ web: { results: [{ title: "B", url: "https://b.io", description: "d" }] } }),
        { status: 200 },
      );
    });

    const r = await webSearchTool.execute(
      { query: "q" },
      {
        ...ctx("custom-key-auto"),
        config: {
          webSearch: {
            apiKey: "custom-template-key",
            custom: {
              url: "https://search.internal.example/search?q={query}",
              headers: { authorization: "Bearer ${CUSTOM_SEARCH_KEY}" },
            },
          },
        },
      },
    );
    expect(hosts).toEqual(["html.duckduckgo.com", "www.bing.com", "search.internal.example"]);
    expect(hosts).not.toContain("api.search.brave.com");
    expect(r.isError).toBe(true);
  });

  it("webSearch.strategy=keyed-first preserves the keyed-provider-first order", async () => {
    keyedEnv();
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const host = new URL(url).hostname;
      hosts.push(host);
      if (host === "api.search.brave.com") {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
      }
      return new Response(
        JSON.stringify({ organic: [{ title: "S", link: "https://s.io", snippet: "snip" }] }),
        { status: 200 },
      );
    });

    const r = await webSearchTool.execute(
      { query: "q" },
      {
        ...ctx("keyed-first"),
        config: { webSearch: { strategy: "keyed-first" } },
      },
    );
    expect(r.isError).toBeFalsy();
    expect(hosts).toEqual(["api.search.brave.com", "google.serper.dev"]);
    expect(hosts).not.toContain("html.duckduckgo.com");
  });

  it("annotates the tool telemetry span without recording the query", async () => {
    keyedEnv();
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({ organic: [{ title: "S", link: "https://s.io", snippet: "snip" }] }),
        { status: 200 },
      ),
    );
    const span = {
      traceId: "1".repeat(32),
      spanId: "2".repeat(16),
      name: "codepilot.tool_call",
      kind: 1,
      startTimeUnixNano: "0",
      attributes: {} as Record<string, unknown>,
      events: [] as Array<Record<string, unknown>>,
      status: { code: 0 },
      resource: { attributes: {} },
    };
    const sensitiveQuery = "query-that-must-not-enter-telemetry";
    const r = await webSearchTool.execute(
      { query: sensitiveQuery },
      {
        ...ctx("telemetry"),
        config: { webSearch: { provider: "serper", apiKey: "sk" } },
        span: span as never,
      },
    );
    expect(r.isError).toBeFalsy();
    expect(span.attributes["web_search.provider"]).toBeDefined();
    expect(span.attributes["web_search.cost_model"]).toBeDefined();
    expect(span.attributes["web_search.attempt_count"]).toBe(1);
    expect(span.attributes["web_search.attempt_latency_ms"]).toBeDefined();
    expect(JSON.stringify({ attributes: span.attributes, events: span.events })).not.toContain(sensitiveQuery);
  });

  it("falls back deterministically on 429, records workspace cooldown, and skips the cooled provider cross-session", async () => {
    keyedEnv();
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      hosts.push(new URL(url).hostname);
      if (new URL(url).hostname === "api.search.brave.com") {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "120" } });
      }
      return new Response(
        JSON.stringify({ organic: [{ title: "S", link: "https://s.io", snippet: "snip" }] }),
        { status: 200 },
      );
    });

    const first = await webSearchTool.execute({ query: "q" }, keyedFirstCtx("session-one"));
    expect(first.isError).toBeFalsy();
    expect(hosts).toEqual(["api.search.brave.com", "google.serper.dev"]);
    expect(first.structuredContent).toMatchObject({
      search: {
        provider: "serper",
        costModel: "free-tier",
        privacyHosts: ["google.serper.dev"],
        fallback: [{ provider: "brave", reason: "rate-limit" }],
      },
    });
    expect(first.content).toContain("Search provider: serper");
    expect(first.content).toContain("fallback brave: rate-limit");

    const ledgerPath = projectStatePath(cwd, "web-search-cooldowns.json");
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf-8")) as Record<string, { until: number; kind: string }>;
    expect(Object.values(ledger).some((row) => row.kind === "rate-limit" && row.until > Date.now())).toBe(true);

    hosts.length = 0;
    const second = await webSearchTool.execute({ query: "q2" }, keyedFirstCtx("session-two"));
    expect(second.isError).toBeFalsy();
    expect(hosts).toEqual(["google.serper.dev"]);
    expect(second.structuredContent).toMatchObject({
      search: {
        provider: "serper",
        cooldownSkips: [{ provider: "brave", kind: "rate-limit" }],
      },
    });
  });

  it("uses session affinity when the earlier fallback left no active cooldown", async () => {
    keyedEnv();
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      hosts.push(new URL(url).hostname);
      if (new URL(url).hostname === "api.search.brave.com") {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
      }
      return new Response(
        JSON.stringify({ organic: [{ title: "S", link: "https://s.io", snippet: "snip" }] }),
        { status: 200 },
      );
    });

    await webSearchTool.execute({ query: "q" }, keyedFirstCtx("session-affinity"));
    hosts.length = 0;
    await webSearchTool.execute({ query: "q2" }, keyedFirstCtx("session-affinity"));
    expect(hosts).toEqual(["google.serper.dev"]);

    hosts.length = 0;
    await webSearchTool.execute({ query: "q3" }, keyedFirstCtx("different-session"));
    expect(hosts).toEqual(["api.search.brave.com", "google.serper.dev"]);
  });


  it("keyless 403 exhaustion is cooled down instead of repeatedly scraping blocked endpoints", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      return new Response("blocked", { status: 403 });
    });
    const first = await webSearchTool.execute({ query: "q" }, ctx("keyless-one"));
    expect(first.isError).toBe(true);
    expect(urls.length).toBeGreaterThan(0);
    urls.length = 0;
    const second = await webSearchTool.execute({ query: "q2" }, ctx("keyless-two"));
    expect(second.isError).toBe(true);
    expect(urls).toEqual([]);
    expect(second.structuredContent).toMatchObject({
      search: { cooldownSkips: [{ provider: "duckduckgo", kind: "keyless-exhaustion" }] },
    });
  });

  it("an explicit provider reports auth failure without hidden fallback", async () => {
    keyedEnv();
    const hosts: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      hosts.push(new URL(url).hostname);
      return new Response("bad key", { status: 401 });
    });
    const r = await webSearchTool.execute(
      { query: "q" },
      {
        ...ctx("explicit"),
        config: { webSearch: { provider: "brave", apiKey: "bk" } },
      },
    );
    expect(r.isError).toBe(true);
    expect(hosts).toEqual(["api.search.brave.com"]);
    expect(r.content).toContain("auth");
    expect(r.content).toContain("webSearch.provider");
    expect(r.structuredContent).toMatchObject({
      search: { provider: "brave", errorKind: "auth", hiddenFallback: false },
    });
  });
});
