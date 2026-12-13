#!/usr/bin/env node
// Regenerate inlined catalog seeds from packages/core/catalog/*.json. The
// inline copies are the offline seeds for the Bun-compiled binary, where the
// relative readFileSync has no backing file in the virtual FS. Run after
// editing any catalog; the sync tests pin equality.
import { readFileSync, writeFileSync } from "node:fs";

const J = (o) => JSON.stringify(o, null, 2);

const targets = [
  {
    json: "packages/core/catalog/connectors.json",
    pick: (d) => d.connectors,
    out: "packages/providers/src/connectorsSeed.ts",
    header: 'import type { ConnectorRecipe } from "./connectors.js";\n\n',
    type: "ConnectorRecipe[]",
    name: "INLINE_CONNECTOR_SEED",
    label: "connectors",
  },
  {
    json: "packages/core/catalog/mcp-markets.json",
    pick: (d) => d.markets,
    out: "packages/core/src/mcp/mcpMarketsSeed.ts",
    header: 'import type { McpMarketLink } from "./mcpRegistry.js";\n\n',
    type: "McpMarketLink[]",
    name: "INLINE_MCP_MARKETS_SEED",
    label: "mcp-markets",
  },
  {
    json: "packages/core/catalog/search-engines.json",
    pick: (d) => d.engines,
    out: "packages/core/src/config/searchEnginesSeed.ts",
    header: 'import type { SearchEngineTemplate } from "./searchEngines.js";\n\n',
    type: "SearchEngineTemplate[]",
    name: "INLINE_SEARCH_ENGINES_SEED",
    label: "search-engines",
  },
  {
    json: "packages/core/catalog/plugins.json",
    pick: (d) => d,
    out: "packages/core/src/plugins/pluginsSeed.ts",
    header: "",
    type: "{ version?: number; updatedAt?: string; plugins?: unknown }",
    name: "INLINE_PLUGINS_SEED",
    label: "plugins",
  },
];

const docComment = (label) => `/**
 * Inlined copy of \`catalog/${label}.json\`. Regenerate with
 * \`node scripts/update-catalog-seeds.mjs\` after editing the catalog; the seed
 * is the offline/boot fallback for the compiled binary (and any environment
 * where the bundled JSON is unreadable). The GitHub catalog still overrides it daily.
 */
`;

let fail = false;
for (const t of targets) {
  const data = t.pick(JSON.parse(readFileSync(t.json, "utf-8")));
  const n = Array.isArray(data) ? data.length : (data.plugins?.length ?? 0);
  if (!n) {
    console.error(`${t.label}: empty payload — refusing to write an empty seed`);
    fail = true;
    continue;
  }
  writeFileSync(t.out, `${t.header}${docComment(t.label)}export const ${t.name}: ${t.type} = ${J(data)};\n`);
  console.log(`${t.label}: seed regenerated (${n} entries)`);
}
process.exit(fail ? 1 : 0);
