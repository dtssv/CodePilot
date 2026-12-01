#!/usr/bin/env node
/**
 * Emit `schema/wire.schema.json` from the compiled Zod wire schemas in dist/.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zodToJsonSchema } from "zod-to-json-schema";
import { WIRE_SCHEMA_REGISTRY } from "../dist/server/wireSchemas.js";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(pkgRoot, "schema", "wire.schema.json");
const checkOnly = process.argv.includes("--check");

const definitions = {};
for (const [name, schema] of Object.entries(WIRE_SCHEMA_REGISTRY)) {
  const fragment = zodToJsonSchema(schema, {
    target: "openApi3",
    $refStrategy: "none",
  });
  delete fragment.$schema;
  definitions[name] = fragment;
}

const doc = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "CodePilot protocol wire types",
  definitions,
};
const rendered = `${JSON.stringify(doc, null, 2)}\n`;

if (checkOnly) {
  if (!existsSync(outPath)) {
    process.stderr.write(`Missing wire schema file: ${outPath}. Run pnpm --filter @codepilot/protocol gen:schema.\n`);
    process.exit(1);
  }
  const current = readFileSync(outPath, "utf-8");
  if (current !== rendered) {
    process.stderr.write(`Wire schema is out of date: ${outPath}. Run pnpm --filter @codepilot/protocol gen:schema.\n`);
    process.exit(1);
  }
  process.exit(0);
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, rendered);