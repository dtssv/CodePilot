import { callMcpTool, mcpTextContent } from "./mcp.js";
import { clipSearchSnippet, searchObjective } from "./snippet.js";
import { SearchProviderError, type SearchHit, type SearchLocale } from "../types.js";

export const EXA_ENDPOINT = "https://mcp.exa.ai/mcp";

function parseExaResults(text: string): SearchHit[] {
  return text.split(/\n\n---\n\n/).flatMap((block) => {
    const url = /^URL:\s*(.+)$/m.exec(block)?.[1]?.trim();
    if (!url) return [];
    const title = /^Title:\s*(.+)$/m.exec(block)?.[1]?.trim();
    const published = /^Published:\s*(.+)$/m.exec(block)?.[1]?.trim();
    const content = /^(?:Highlights|Text):\s*\n?([\s\S]*)$/m.exec(block)?.[1]?.trim();
    const snippet = [published && published !== "N/A" ? `Published: ${published}` : "", content ?? ""].filter(Boolean).join("\n");
    return [
      {
        title: title && title !== "N/A" ? title : url,
        url,
        snippet: clipSearchSnippet(snippet),
      },
    ];
  });
}

/** Exa's hosted MCP search endpoint accepts a limited keyless lane; when an
 * API key is present it is passed using Exa's documented header. */
export async function exaSearch(
  query: string,
  max: number,
  backend: { apiKey?: string | undefined; endpoint?: string | undefined },
  locale: SearchLocale,
  signal: AbortSignal,
): Promise<SearchHit[]> {
  const result = await callMcpTool(
    backend.endpoint ?? EXA_ENDPOINT,
    "web_search_exa",
    {
      query,
      objective: searchObjective(query, locale),
      numResults: Math.min(max, 20),
    },
    signal,
    backend.apiKey ? { "x-api-key": backend.apiKey } : {},
  );
  const text = mcpTextContent(result);
  if (!text)
    throw new SearchProviderError("Exa returned no text search results", {
      status: 502,
    });
  return parseExaResults(text).slice(0, max);
}
