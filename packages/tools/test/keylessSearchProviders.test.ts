// Structured keyless provider request/response shapes. These providers are the
// quality-first layer of auto web_search; DuckDuckGo/Bing HTML remains only a
// downstream fallback.

import { afterEach, describe, expect, it, vi } from "vitest";
import { exaSearch } from "../src/web_search/providers/exa.js";
import { firecrawlSearch } from "../src/web_search/providers/firecrawl.js";
import { parallelSearch } from "../src/web_search/providers/parallel.js";
import { clipSearchSnippet } from "../src/web_search/providers/snippet.js";
import { tavilySearch } from "../src/web_search/providers/tavily.js";

const locale = { freshness: "week" as const };
const signal = new AbortController().signal;

afterEach(() => {
  vi.restoreAllMocks();
});

function requestCapture() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return {
    calls,
    install(responseFor: (url: string) => Response) {
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return responseFor(url);
      });
    },
  };
}

describe("structured keyless search providers", () => {
  it("clips long structured evidence passages to a bounded snippet", () => {
    const clipped = clipSearchSnippet(`start ${"evidence ".repeat(120)}`, 600);
    expect(clipped.length).toBeLessThanOrEqual(601);
    expect(clipped.endsWith("…")).toBe(true);
  });

  it("exa posts the MCP search call and parses text blocks from an SSE response", async () => {
    const capture = requestCapture();
    capture.install(
      () =>
        new Response(
          "event: message\n" +
            'data: {"jsonrpc":"2.0","id":0,"method":"notifications/message","params":{}}\n\n' +
            "event: message\n" +
            'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"URL: https://a.dev\\nTitle: Alpha\\nPublished: 2025-01-02\\nHighlights:\\nfirst highlight\\n\\n---\\n\\nURL: https://b.dev\\nTitle: Beta\\nText:\\nsecond text"}]}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    );

    const hits = await exaSearch("query", 8, {}, locale, signal);
    expect(capture.calls).toHaveLength(1);
    expect(capture.calls[0]!.url).toBe("https://mcp.exa.ai/mcp");
    expect(capture.calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(capture.calls[0]!.init.body as string)).toMatchObject({
      method: "tools/call",
      params: {
        name: "web_search_exa",
        arguments: { query: "query", numResults: 8 },
      },
    });
    expect(hits).toEqual([
      {
        title: "Alpha",
        url: "https://a.dev",
        snippet: "Published: 2025-01-02\nfirst highlight",
      },
      { title: "Beta", url: "https://b.dev", snippet: "second text" },
    ]);
  });

  it("exa carries an optional key in the endpoint query parameter", async () => {
    const capture = requestCapture();
    capture.install(
      () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [{ type: "text", text: "URL: https://a.dev\nTitle: A" }],
            },
          }),
          { status: 200 },
        ),
    );
    await exaSearch("query", 8, { apiKey: "exa-key" }, locale, signal);
    expect((capture.calls[0]!.init.headers as Record<string, string>)["x-api-key"]).toBe("exa-key");
  });

  it("tavily uses the keyless access header without a key and maps freshness", async () => {
    const capture = requestCapture();
    capture.install(
      () =>
        new Response(
          JSON.stringify({
            results: [{ title: "T", url: "https://t.dev", content: "content" }],
          }),
          { status: 200 },
        ),
    );
    const hits = await tavilySearch("query", 5, {}, locale, signal);
    const headers = capture.calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-tavily-access-mode"]).toBe("keyless");
    expect(headers.authorization).toBeUndefined();
    expect(JSON.parse(capture.calls[0]!.init.body as string)).toMatchObject({
      query: "query",
      max_results: 5,
      time_range: "week",
    });
    expect(hits).toEqual([{ title: "T", url: "https://t.dev", snippet: "content" }]);
  });

  it("tavily upgrades to bearer auth when a key is configured", async () => {
    const capture = requestCapture();
    capture.install(() => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    await tavilySearch("query", 5, { apiKey: "tv-key" }, locale, signal);
    const headers = capture.calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer tv-key");
    expect(headers["x-tavily-access-mode"]).toBeUndefined();
  });

  it("parallel parses structured MCP results and preserves publish dates", async () => {
    const capture = requestCapture();
    capture.install(
      () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                results: [
                  {
                    url: "https://p.dev",
                    title: "Parallel Hit",
                    publish_date: "2025-03-04",
                    excerpts: ["one", "two"],
                  },
                ],
              },
            },
          }),
          { status: 200 },
        ),
    );
    const hits = await parallelSearch("objective", 8, {}, locale, signal);
    const parallelBody = JSON.parse(capture.calls[0]!.init.body as string);
    expect(parallelBody).toMatchObject({
      params: {
        name: "web_search",
        arguments: { search_queries: ["objective"] },
      },
    });
    expect(parallelBody.params.arguments.objective).toContain("objective");
    expect(parallelBody.params.arguments.objective).toContain("past week");
    expect(hits).toEqual([
      {
        title: "Parallel Hit",
        url: "https://p.dev",
        snippet: "Published: 2025-03-04\none\ntwo",
      },
    ]);
  });

  it("parallel sends bearer auth when a key is configured", async () => {
    const capture = requestCapture();
    capture.install(
      () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { structuredContent: { results: [] } },
          }),
          { status: 200 },
        ),
    );
    await parallelSearch("query", 8, { apiKey: "parallel-key" }, locale, signal);
    expect((capture.calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer parallel-key");
  });

  it("firecrawl parses the JSON document embedded in MCP text content", async () => {
    const capture = requestCapture();
    const payload = JSON.stringify({
      data: {
        web: [
          {
            url: "https://f.dev",
            title: "Fire Hit",
            description: "fire description",
          },
        ],
      },
    });
    capture.install(
      () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: payload }] },
          }),
          { status: 200 },
        ),
    );
    const hits = await firecrawlSearch("query", 8, {}, locale, signal);
    expect(JSON.parse(capture.calls[0]!.init.body as string)).toMatchObject({
      params: {
        name: "firecrawl_search",
        arguments: { query: "query", limit: 8 },
      },
    });
    expect(hits).toEqual([{ title: "Fire Hit", url: "https://f.dev", snippet: "fire description" }]);
  });
});
