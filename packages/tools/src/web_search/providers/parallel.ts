import { htmlToText } from "../../webFetch.js";
import { callMcpTool } from "./mcp.js";
import { clipSearchSnippet, searchObjective } from "./snippet.js";
import { SearchProviderError, type SearchHit, type SearchLocale } from "../types.js";

export const PARALLEL_ENDPOINT = "https://mcp.parallel.ai/mcp";

/** Parallel's hosted MCP search endpoint. Keyless access is deliberately
 * rate-limited by the service; a bearer key upgrades the same endpoint. */
export async function parallelSearch(
  query: string,
  max: number,
  backend: { apiKey?: string | undefined; endpoint?: string | undefined },
  locale: SearchLocale,
  signal: AbortSignal,
): Promise<SearchHit[]> {
  const result = (await callMcpTool(
    backend.endpoint ?? PARALLEL_ENDPOINT,
    "web_search",
    { objective: searchObjective(query, locale), search_queries: [query] },
    signal,
    backend.apiKey ? { authorization: `Bearer ${backend.apiKey}` } : {},
  )) as {
    structuredContent?:
      | {
          results?:
            | Array<{
                url?: string | undefined;
                title?: string | null | undefined;
                publish_date?: string | null | undefined;
                excerpts?: string[] | undefined;
              }>
            | undefined;
        }
      | undefined;
  };
  const rows = result.structuredContent?.results;
  if (!Array.isArray(rows)) {
    throw new SearchProviderError("Parallel returned no structured search results", { status: 502 });
  }
  return rows
    .map((r) => ({
      title: htmlToText(r.title ?? r.url ?? ""),
      url: r.url ?? "",
      snippet: clipSearchSnippet(htmlToText([r.publish_date ? `Published: ${r.publish_date}` : "", ...(r.excerpts ?? [])].filter(Boolean).join("\n"))),
    }))
    .slice(0, max);
}
