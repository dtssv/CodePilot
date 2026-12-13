// Plugin manifest validation: strict zod schema reusing the core hooks/mcp
// config schemas. Unknown hook event names and malformed entries are rejected
// at load — a plugin that cannot parse never merges anything (fail-closed).

import { z } from "zod";
import { HooksConfigSchema } from "../config/schemaHooks.js";
import { McpServerConfigSchema } from "../config/schemaMcp.js";
import { PLUGIN_PERMISSIONS } from "@codepilot/plugins/types.js";

export const PluginProviderTemplateSchema = z
  .object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    provider: z.string().min(1),
    baseURL: z.string().optional(),
    models: z.array(z.string()).optional(),
    smallModel: z.string().optional(),
    description: z.string().optional(),
    requiresBaseURL: z.boolean().optional(),
  })
  .strict();

const PluginRuntimeSchema = z.union([
  z.string().min(1),
  z
    .object({
      module: z.string().min(1),
      name: z.string().optional(),
      default: z.boolean().optional(),
      isolated: z.boolean().optional(),
    })
    .strict(),
]);

/** Strict plugin.json schema. `.strict()` at every object level: unknown keys
 * in a trust-sensitive manifest are far more likely typos than forward-compat
 * features, and a misspelled `permissions` must never silently drop the gate. */
const PluginManifestSchema = z
  .object({
    name: z.string().min(1),
    displayName: z.string().optional(),
    description: z.string().min(1),
    version: z.string().min(1),
    author: z.string().optional(),
    homepage: z.string().optional(),
    minCodepilotVersion: z.string().optional(),
    apiVersion: z.number().int().positive().optional(),
    hooks: HooksConfigSchema.optional(),
    mcpServers: z.record(z.string().min(1), McpServerConfigSchema).optional(),
    // Lenient by design at this layer: templates are plain-data contributions
    // with no execution surface. Malformed entries are skipped per-item at
    // collect time (collectPluginProviderTemplates) rather than rejecting the
    // whole plugin — a bad template must not sink trust-relevant contributions.
    providerTemplates: z.array(z.unknown()).optional(),
    // Declarative tool contribution: module paths (relative to the plugin
    // root) whose exports are plugin tool definitions. Load-time validation
    // checks each module actually exports valid ToolDefs — a declared module
    // with no valid export is a load error, so `toolsPartial` surfaces real
    // inconsistency instead of guessing. Execution semantics identical to
    // programmatic registerTool (same isolated worker / in-process split).
    contributes: z
      .strictObject({
        tools: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
    permissions: z
      .array(z.enum(PLUGIN_PERMISSIONS as unknown as [import("@codepilot/plugins/types.js").PluginPermission, ...import("@codepilot/plugins/types.js").PluginPermission[]]))
      .optional(),
    enabled: z.boolean().optional(),
    runtime: PluginRuntimeSchema.optional(),
  })
  .strict();

/** Output type: the wire shape with `mcpServers` retyped to the canonical
 * config — the empty-string legacy `type` is normalized away before return
 * (see parsePluginManifest), so the canonical typing is honest, not a cast
 * over a lie. */
type ValidatedPluginManifest = Omit<z.infer<typeof PluginManifestSchema>, "mcpServers"> & {
  mcpServers?: Record<string, import("@codepilot/contracts/config.js").McpServerConfig>;
};

/** Parse a manifest text strictly. Returns the manifest or a human-readable
 * reason — callers decide skip-vs-error, but the reason must never be silent. */
export function parsePluginManifest(
  text: string,
): { ok: true; manifest: ValidatedPluginManifest } | { ok: false; reason: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = PluginManifestSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return { ok: false, reason: `invalid manifest: ${issues}` };
  }
  // Normalize the wire-legacy `type: ""` (empty string meant stdio in user
  // config files) away: plugin manifests are a newer surface, and the canonical
  // McpServerConfig type has no empty-string variant. Mutating the parsed copy
  // is safe — zod already deep-cloned the input.
  if (parsed.data.mcpServers) {
    for (const entry of Object.values(parsed.data.mcpServers)) {
      if ((entry as { type?: string }).type === "") delete (entry as { type?: string }).type;
    }
  }
  return { ok: true, manifest: parsed.data as ValidatedPluginManifest };
}
