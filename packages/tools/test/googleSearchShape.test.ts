// googleSearch request-shaping branches: locale/dateRestrict parameter
// arms, custom endpoint override, and per-item field fallbacks — the wire
// shape a Google CSE key actually produces.

import { afterEach, describe, expect, it } from "vitest";

import { googleSearch } from "../src/web_search/providers/google.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubFetch(body: unknown, ok = true, status = 200): URLSearchParams[] {
  const seen: URLSearchParams[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    seen.push(new URLSearchParams(url.split("?")[1] ?? ""));
    return {
      ok,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  }) as never;
  return seen;
}

const backend = { apiKey: "key", cx: "cx" };
const sig = new AbortController().signal;

describe("googleSearch request shaping", () => {
  it("missing apiKey and missing cx fail fast before any fetch", async () => {
    await expect(googleSearch("q", 5, {}, {} as never, sig, {} as never)).rejects.toThrow("API key");
    await expect(googleSearch("q", 5, { apiKey: "k" }, {} as never, sig, {} as never)).rejects.toThrow("CSE");
  });

  it("locale language sets lr/hl, region sets gl", async () => {
    const seen = stubFetch({ items: [] });
    await googleSearch("q", 5, backend, { language: "zh", region: "cn" } as never, sig, {} as never);
    expect(seen[0]!.get("lr")).toBe("lang_zh");
    expect(seen[0]!.get("hl")).toBe("zh");
    expect(seen[0]!.get("gl")).toBe("cn");
  });

  it("absent locale leaves lr/hl/gl unset", async () => {
    const seen = stubFetch({ items: [] });
    await googleSearch("q", 5, backend, {} as never, sig, {} as never);
    expect(seen[0]!.get("lr")).toBeNull();
    expect(seen[0]!.get("gl")).toBeNull();
  });

  it("freshness maps to a dateRestrict parameter", async () => {
    const seen = stubFetch({ items: [] });
    await googleSearch("q", 5, backend, { freshness: "day" } as never, sig, {} as never);
    expect(seen[0]!.get("dateRestrict")).toBeTruthy();
  });

  it("missing items array maps to zero hits rather than throwing", async () => {
    stubFetch({});
    const hits = await googleSearch("q", 5, backend, {} as never, sig, {} as never);
    expect(hits).toEqual([]);
  });

  it("missing item fields fall back to empty strings", async () => {
    stubFetch({ items: [{}] });
    const hits = await googleSearch("q", 5, backend, {} as never, sig, {} as never);
    expect(hits[0]).toEqual({ title: "", url: "", snippet: "" });
  });

  it("custom endpoint replaces the default base", async () => {
    let url = "";
    globalThis.fetch = (async (input: unknown) => {
      url = String(input);
      return { ok: true, status: 200, json: async () => ({ items: [] }) };
    }) as never;
    await googleSearch("q", 5, { ...backend, endpoint: "https://proxy.local/cse" }, {} as never, sig, {} as never);
    expect(url.startsWith("https://proxy.local/cse?")).toBe(true);
  });

  it("non-ok response throws the HTTP status", async () => {
    stubFetch({}, false, 429);
    await expect(googleSearch("q", 5, backend, {} as never, sig, {} as never)).rejects.toThrow("HTTP 429");
  });
});
