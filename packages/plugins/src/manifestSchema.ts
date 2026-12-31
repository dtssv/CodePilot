// Plugin manifest validation: strict zod schema reusing the core hooks/mcp
// config schemas. Unknown hook event names and malformed entries are rejected
// at load — a plugin that cannot parse never merges anything (fail-closed).

import { isAbsolute } from "node:path";
import { HooksConfigSchema } from "@codepilot/hooks/configSchema.js";
import { McpServerConfigSchema } from "@codepilot/mcp/configSchema.js";
import { z } from "zod";
import { PLUGIN_PERMISSIONS } from "./types.js";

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

/** A prompt section a plugin contributes into the static system-prompt tier.
 * `text` is static content (hashed with the manifest — the trust instrument
 * covers it verbatim); `dynamicModule` names a module (relative to the plugin
 * root) whose exported render function is evaluated at assembly time. Exactly
 * one of the two must be present. The order floor keeps plugin text inside
 * the user zone: core policy sections occupy orders below 1000 and a plugin
 * must not interleave with them. */
function isContainedModulePath(value: string): boolean {
  if (!value || value.includes("\0")) return false;
  if (isAbsolute(value) || /^[a-zA-Z]:/.test(value) || value.startsWith("\\") || value.startsWith("/")) return false;
  return !value.split(/[\\/]+/).includes("..");
}

export const PluginPromptSectionSchema = z
  .strictObject({
    name: z.string().min(1),
    order: z.number().int().min(1000, "plugin prompt sections must order at 1000 or above — orders below 1000 are the reserved core policy zone"),
    text: z.string().optional(),
    dynamicModule: z.string().min(1).optional(),
    requires: z.array(z.string().min(1)).optional(),
  })
  .refine((s) => (s.text !== undefined) !== (s.dynamicModule !== undefined), {
    message: "exactly one of text or dynamicModule is required",
  })
  .refine((s) => s.dynamicModule === undefined || isContainedModulePath(s.dynamicModule), {
    message: "dynamicModule must be a relative path inside the plugin directory",
  });

/** One user-facing configuration field a plugin declares. The settings UI
 * renders a form from these declarations; the runtime reads the resolved
 * values (user value or default) through its toolkit. `options` constrains a
 * string field to an enum-like select. */
export const PluginUserConfigFieldSchema = z
  .strictObject({
    type: z.enum(["string", "number", "boolean"]),
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    options: z.array(z.string().min(1)).min(1).optional(),
  })
  .refine((f) => f.options === undefined || f.type === "string", {
    message: "options are only valid for string fields",
  })
  .refine((f) => f.default === undefined || typeof f.default === f.type, {
    message: "default must match the declared type",
  })
  .refine((f) => f.default === undefined || f.options === undefined || (typeof f.default === "string" && f.options.includes(f.default)), {
    message: "default must be one of the declared options",
  });

export const PluginUserConfigSchema = z.record(
  z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, "config keys must be identifiers"),
  PluginUserConfigFieldSchema,
);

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
        promptSections: z.array(PluginPromptSectionSchema).optional(),
      })
      .strict()
      .optional(),
    permissions: z
      .array(z.enum(PLUGIN_PERMISSIONS as unknown as [import("./types.js").PluginPermission, ...import("./types.js").PluginPermission[]]))
      .optional(),
    // User-facing configuration schema: key → field declaration. The runtime
    // reads resolved values through its toolkit; users edit them in settings.
    userConfig: PluginUserConfigSchema.optional(),
    enabled: z.boolean().optional(),
    runtime: PluginRuntimeSchema.optional(),
  })
  .strict();

/** Output type: the wire shape with `mcpServers` retyped to the canonical
 * config — the empty-string legacy `type` is normalized away before return
 * (see parsePluginManifest), so the canonical typing is honest, not a cast
 * over a lie. */
type ValidatedPluginManifest = Omit<z.infer<typeof PluginManifestSchema>, "mcpServers"> & {
  mcpServers?: Record<string, import("@codepilot/contracts/config.js").McpServerConfig> | undefined;
};

/** Parse a manifest text strictly. Returns the manifest or a human-readable
 * reason — callers decide skip-vs-error, but the reason must never be silent. */
export function parsePluginManifest(text: string): { ok: true; manifest: ValidatedPluginManifest } | { ok: false; reason: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      reason: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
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
      if ((entry as { type?: string | undefined }).type === "") delete (entry as { type?: string | undefined }).type;
    }
  }
  return { ok: true, manifest: parsed.data as ValidatedPluginManifest };
}
