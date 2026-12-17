// Keyless-search fallback ladder: DuckDuckGo first, Bing on network/parse
// failure — and when both fail the aggregate error must name what was tried,
// because "no results" and "the whole keyless path is down" drive different
// operator responses.

import { afterEach, describe, expect, it } from "vitest";

import { duckDuckGoSearch } from "@codepilot/tools/web_search/providers/duckduckgo.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubFetch(handler: (url: string) => { ok: boolean; status: number; body: string }): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    const r = handler(url);
    return { ok: r.ok, status: r.status, text: async () => r.body };
  }) as never;
  return urls;
}

const locale = { language: "en", region: "us", freshness: undefined } as never;
const sig = new AbortController().signal;

const DDG_HIT_HTML = `<a class="result__a" href="https://example.com/x">Example Title</a>
<a class="result__snippet">snippet text</a>`;
const BING_HIT_HTML = `<li class="b_algo"><h2><a href="https://example.com/y">Bing Title</a></h2><p>bing snippet</p></li>`;

describe("duckDuckGoSearch fallback ladder", () => {
  it("DuckDuckGo hits return without ever touching Bing", async () => {
    const urls = stubFetch((url) =>
      url.includes("duckduckgo") ? { ok: true, status: 200, body: DDG_HIT_HTML } : { ok: true, status: 200, body: "" },
    );
    const hits = await duckDuckGoSearch("test", 5, locale, sig);
    expect(hits.length).toBeGreaterThan(0);
    expect(urls.some((u) => u.includes("bing.com"))).toBe(false);
  });

  it("unparseable DuckDuckGo falls through to Bing", async () => {
    const urls = stubFetch((url) =>
      url.includes("bing.com")
        ? { ok: true, status: 200, body: BING_HIT_HTML }
        : { ok: true, status: 200, body: "<html>nothing</html>" },
    );
    const hits = await duckDuckGoSearch("test", 5, locale, sig);
    expect(hits.length).toBeGreaterThan(0);
    expect(urls.some((u) => u.includes("bing.com"))).toBe(true);
  });

  it("DuckDuckGo HTTP failure also falls through to Bing", async () => {
    const urls = stubFetch((url) =>
      url.includes("bing.com")
        ? { ok: true, status: 200, body: BING_HIT_HTML }
        : { ok: false, status: 403, body: "" },
    );
    const hits = await duckDuckGoSearch("test", 5, locale, sig);
    expect(hits.length).toBeGreaterThan(0);
  });

  it("both engines failing throws an aggregate error naming both", async () => {
    stubFetch(() => ({ ok: false, status: 500, body: "" }));
    await expect(duckDuckGoSearch("test", 5, locale, sig)).rejects.toThrow(/DuckDuckGo.*Bing/s);
  });

  it("both engines returning unparseable HTML throws the no-results aggregate", async () => {
    stubFetch(() => ({ ok: true, status: 200, body: "<html>nothing</html>" }));
    await expect(duckDuckGoSearch("test", 5, locale, sig)).rejects.toThrow(/no parseable results/);
  });
});
