import type { ToolContext } from "@codepilot/kernel/types.js";
import { htmlToText } from "../../webFetch.js";
import { serperTbs } from "../backend.js";
import { httpSearchError, type SearchHit, type SearchLocale } from "../types.js";

export async function serperSearch(
  query: string,
  max: number,
  backend: { apiKey?: string | undefined; endpoint?: string | undefined },
  locale: SearchLocale,
  signal: AbortSignal,
  _ctx: ToolContext,
): Promise<SearchHit[]> {
  if (!backend.apiKey) throw new Error("missing API key (set webSearch.apiKey or SERPER_API_KEY)");
  const base = backend.endpoint ?? "https://google.serper.dev/search";
  const body: Record<string, unknown> = { q: query, num: Math.min(max, 20) };
  if (locale.language) body.hl = locale.language;
  if (locale.region) body.gl = locale.region;
  const tbs = serperTbs(locale.freshness);
  if (tbs) body.tbs = tbs;
  const res = await fetch(base, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      "x-api-key": backend.apiKey,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw httpSearchError(res);
  const json = (await res.json()) as {
    organic?:
      | Array<{
          title?: string | undefined;
          link?: string | undefined;
          snippet?: string | undefined;
        }>
      | undefined;
  };
  return (json.organic ?? []).map((r) => ({
    title: htmlToText(r.title ?? ""),
    url: r.link ?? "",
    snippet: htmlToText(r.snippet ?? ""),
  }));
}
