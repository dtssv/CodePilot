// JSON Schema publication for user-edited config files: editors validate
// `.codepilot/config.json` / `mcp.json` and
// autocomplete keys when the file carries a `$schema` pointer. Generated from
// the live zod schemas — never hand-maintained, so the published schema
// cannot drift from what the loader actually accepts.
//
// Honest lossiness: `.refine`/`.superRefine` invariants are runtime-only and
// do NOT appear in the output (JSON Schema cannot express cross-field rules).
// The published schema validates structure and types; zod remains the strict
// authority at load time.

import { zodToJsonSchema } from "zod-to-json-schema";
import { CodepilotConfigSchema, McpServerConfigSchema } from "./schema.js";
import { z } from "zod";

const DRAFT = "http://json-schema.org/draft-07/schema#";

export interface PublishedSchema {
  $schema: string;
  $id: string;
  title: string;
  [key: string]: unknown;
}

/** JSON Schema for `.codepilot/config.json` (and its project/home variants). */
export function configJsonSchema(): PublishedSchema {
  const body = zodToJsonSchema(CodepilotConfigSchema as z.ZodTypeAny, {
    target: "jsonSchema7",
    // Inline every definition — editors resolve `$ref` poorly across files,
    // and a self-contained schema is the whole point of the artifact.
    $refStrategy: "none",
  }) as Record<string, unknown>;
  return {
    $schema: DRAFT,
    $id: "https://codepilot.dev/schemas/config.schema.json",
    title: "CodePilot configuration",
    ...body,
  };
}

/** JSON Schema for a standalone `mcp.json`: `{ mcpServers: { name: cfg } }`,
 * matching what the loader accepts in that file. */
export function mcpJsonSchema(): PublishedSchema {
  const fileShape = z.object({
    mcpServers: z.record(z.string().min(1), McpServerConfigSchema),
  });
  const body = zodToJsonSchema(fileShape, {
    target: "jsonSchema7",
    $refStrategy: "none",
  }) as Record<string, unknown>;
  return {
    $schema: DRAFT,
    $id: "https://codepilot.dev/schemas/mcp.schema.json",
    title: "CodePilot MCP servers",
    ...body,
  };
}
