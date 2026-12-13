#!/usr/bin/env node
// Regenerate the INLINE_SEED block in connectors.ts from catalog/connectors.json.
// The inline copy is the offline seed for the Bun-compiled binary, where the
// relative readFileSync has no backing file in the virtual FS. Pattern mirrors
// searchEngines.ts. Run after editing catalog/connectors.json; the sync test
// pins equality.
import { readFileSync, writeFileSync } from "node:fs";

const jsonPath = "packages/core/catalog/connectors.json";
const tsPath = "packages/providers/src/connectorsSeed.ts";
const doc = JSON.parse(readFileSync(jsonPath, "utf-8"));
if (!Array.isArray(doc.connectors) || doc.connectors.length === 0) {
  console.error("catalog/connectors.json has no connectors — refusing to write an empty seed");
  process.exit(1);
}
const literal = JSON.stringify(doc.connectors, null, 2)
  .split("\n")
  .join("\n");

const src = readFileSync(tsPath, "utf-8");
const start = src.indexOf("export const INLINE_CONNECTOR_SEED: ConnectorRecipe[] = [");
if (start === -1) {
  console.error("INLINE_SEED anchor not found — run once manually or check the file layout");
  process.exit(1);
}
// The seed array literal ends at the first `\n];\n` after the anchor.
const endIdx = src.indexOf("\n];\n", start);
if (endIdx === -1) {
  console.error("INLINE_SEED terminator not found");
  process.exit(1);
}
const next = src.slice(0, start) + "export const INLINE_CONNECTOR_SEED: ConnectorRecipe[] = " + literal + ";\n" + src.slice(endIdx + 5);
writeFileSync(tsPath, next);
console.log(`inline seed regenerated: ${doc.connectors.length} connectors`);
