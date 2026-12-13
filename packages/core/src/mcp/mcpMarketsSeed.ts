import type { McpMarketLink } from "./mcpRegistry.js";

/**
 * Inlined copy of `catalog/mcp-markets.json`. Regenerate with
 * `node scripts/update-catalog-seeds.mjs` after editing the catalog; the seed
 * is the offline/boot fallback for the compiled binary (and any environment
 * where the bundled JSON is unreadable). The GitHub catalog still overrides it daily.
 */
export const INLINE_MCP_MARKETS_SEED: McpMarketLink[] = [
  {
    "id": "mcp-so",
    "name": "mcp.so",
    "description": "Open MCP directory — browse and copy server configs.",
    "url": "https://mcp.so"
  },
  {
    "id": "smithery",
    "name": "Smithery",
    "description": "Discover and install MCP servers.",
    "url": "https://smithery.ai"
  },
  {
    "id": "official-registry",
    "name": "Official MCP Registry",
    "description": "Model Context Protocol official registry.",
    "url": "https://registry.modelcontextprotocol.io"
  },
  {
    "id": "mcp-servers",
    "name": "mcp-servers (GitHub)",
    "description": "Reference & community MCP servers on GitHub.",
    "url": "https://github.com/modelcontextprotocol/servers"
  },
  {
    "id": "pulsemcp",
    "name": "PulseMCP",
    "description": "MCP server directory and changelog.",
    "url": "https://www.pulsemcp.com"
  }
];
