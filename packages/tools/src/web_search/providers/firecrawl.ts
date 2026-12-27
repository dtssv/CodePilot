import { htmlToText } from "../../webFetch.js";
import { callMcpTool, mcpTextContent } from "./mcp.js";
import { clipSearchSnippet } from "./snippet.js";
import { SearchProviderError, type SearchHit, type SearchLocale } from "../types.js";

export const FIRECRAWL_ENDPOINT = "https://mcp.firecrawl.dev/v2/mcp";

/** Firecrawl's hosted MCP search endpoint. The same endpoint accepts a bearer
 * key when one is configured, otherwise its limited keyless lane. */
export async function firecrawlSearch(
  query: string,
  max: number,
  backend: { apiKey?: string | undefined; endpoint?: string | undefined },
  _locale: SearchLocale,
  signal: AbortSignal,
): Promise<SearchHit[]> {
  const result = await callMcpTool(
    backend.endpoint ?? FIRECRAWL_ENDPOINT,
    "firecrawl_search",
    { query, limit: Math.min(max, 20) },
    signal,
    backend.apiKey ? { authorization: `Bearer ${backend.apiKey}` } : {},
  );
  const text = mcpTextContent(result);
  if (!text)
    throw new SearchProviderError("Firecrawl returned no text search results", {
      status: 502,
    });
  let parsed: {
    data?:
      | {
          web?:
            | Array<{
                url?: string | undefined;
                title?: string | null | undefined;
                description?: string | null | undefined;
              }>
            | undefined;
        }
      | undefined;
  };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new SearchProviderError("Firecrawl returned unreadable search JSON", {
      status: 502,
    });
  }
  return (parsed.data?.web ?? [])
    .map((r) => ({
      title: htmlToText(r.title ?? r.url ?? ""),
      url: r.url ?? "",
      snippet: clipSearchSnippet(htmlToText(r.description ?? "")),
    }))
    .slice(0, max);
}
