#!/usr/bin/env node
/**
 * Emit `schema/wire.schema.json` from the compiled Zod wire schemas in dist/.
 *
 * Covers named wire types (definitions), the full RPC request/response matrix
 * (methods), and every session event payload (events). The whole document is
 * converted in one pass so repeated shapes share `$ref` definitions and the
 * committed artifact stays compact.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  EVENT_SCHEMAS,
  METHOD_PARAM_SCHEMAS,
  METHOD_RESULT_SCHEMAS,
  WIRE_SCHEMA_REGISTRY,
} from "../dist/server/wireSchemas.js";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(pkgRoot, "schema", "wire.schema.json");
const checkOnly = process.argv.includes("--check");

const objectOf = (entries) => z.object(Object.fromEntries(entries));
const root = z.object({
  definitions: objectOf(Object.entries(WIRE_SCHEMA_REGISTRY)),
  methods: objectOf(
    Object.keys(METHOD_PARAM_SCHEMAS)
      .sort()
      .map((method) => [method, z.object({ params: METHOD_PARAM_SCHEMAS[method], result: METHOD_RESULT_SCHEMAS[method] })]),
  ),
  events: z.object(EVENT_SCHEMAS),
});

const converted = zodToJsonSchema(root, {
  target: "openApi3",
  $refStrategy: "root",
  name: "WireSchema",
});
const nested = converted.definitions.WireSchema.properties;
const methods = {};
for (const [method, schema] of Object.entries(nested.methods.properties)) {
  methods[method] = {
    params: schema.properties.params ?? { description: "No params (notification)" },
    result: schema.properties.result ?? { description: "No response (notification)" },
  };
}
const doc = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "CodePilot protocol wire types",
  definitions: nested.definitions.properties,
  methods,
  events: nested.events.properties,
};
let compact = JSON.stringify(doc)
  .replaceAll("#/definitions/WireSchema/properties/definitions/properties/", "#/definitions/")
  .replaceAll("#/definitions/WireSchema/properties/methods/properties/", "#/methods/")
  .replaceAll("#/definitions/WireSchema/properties/events/properties/", "#/events/");
for (const method of Object.keys(methods)) {
  compact = compact.replaceAll(`#/methods/${method}/properties/`, `#/methods/${method}/`);
}

function formatGenerated(text, filePath) {
  const repoRoot = join(pkgRoot, "..", "..");
  const biomeBin = join(repoRoot, "node_modules", ".bin", process.platform === "win32" ? "biome.cmd" : "biome");
  if (!existsSync(biomeBin)) return text;
  let current = text;
  for (let pass = 0; pass < 3; pass++) {
    const res = spawnSync(biomeBin, ["format", "--config-path", join(repoRoot, "biome.json"), "--stdin-file-path", filePath], {
      input: current,
      encoding: "utf8",
      cwd: repoRoot,
      maxBuffer: 64 * 1024 * 1024,
      shell: process.platform === "win32",
    });
    if (res.status !== 0 || typeof res.stdout !== "string" || res.stdout.length === 0) {
      process.stderr.write(`biome format failed for ${filePath}: ${res.stderr ?? res.error ?? "unknown error"}\n`);
      process.exit(1);
    }
    if (res.stdout === current) return current;
    current = res.stdout;
  }
  return current;
}

const rendered = formatGenerated(`${compact}\n`, outPath);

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
