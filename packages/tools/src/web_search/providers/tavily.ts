import { htmlToText } from "../../webFetch.js";
import { clipSearchSnippet } from "./snippet.js";
import { httpSearchError, type SearchHit, type SearchLocale } from "../types.js";

export const TAVILY_ENDPOINT = "https://api.tavily.com/search";

/** Tavily's structured search API. Without a key it uses Tavily's keyless
 * access lane; with one it uses normal bearer authentication. */
export async function tavilySearch(
  query: string,
  max: number,
  backend: { apiKey?: string | undefined; endpoint?: string | undefined },
  locale: SearchLocale,
  signal: AbortSignal,
): Promise<SearchHit[]> {
  const body: Record<string, unknown> = {
    query,
    search_depth: "basic",
    chunks_per_source: 3,
    max_results: Math.min(max, 20),
  };
  if (locale.freshness) body.time_range = locale.freshness;
  const res = await fetch(backend.endpoint ?? TAVILY_ENDPOINT, {
    method: "POST",
    signal,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "CodePilot",
      "x-client-name": "codepilot",
      ...(backend.apiKey ? { authorization: `Bearer ${backend.apiKey}` } : { "x-tavily-access-mode": "keyless" }),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw httpSearchError(res);
  const json = (await res.json()) as {
    results?:
      | Array<{
          title?: string | undefined;
          url?: string | undefined;
          content?: string | undefined;
        }>
      | undefined;
  };
  return (json.results ?? []).map((r) => ({
    title: htmlToText(r.title ?? ""),
    url: r.url ?? "",
    snippet: clipSearchSnippet(htmlToText(r.content ?? "")),
  }));
}
