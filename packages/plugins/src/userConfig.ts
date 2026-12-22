// Plugin userConfig resolution: manifest-declared schema + user-set values →
// the effective config the plugin runtime sees. Resolution is total and
// forgiving: undeclared user keys drop away, type mismatches fall back to the
// declared default, strings outside their options fall back likewise. A stale
// or hand-edited config file must never crash a plugin runtime — the schema
// is the contract, and the contract always wins.

import type { PluginManifest } from "./types.js";

export type PluginUserConfigValues = Record<string, string | number | boolean>;

/** Resolve the effective config values for one plugin. Only declared keys
 * appear in the output; a key with neither a valid user value nor a declared
 * default is absent (the plugin's own code decides what absence means). */
export function resolvePluginUserConfig(
  manifest: PluginManifest,
  userValues: Record<string, unknown> | undefined,
): PluginUserConfigValues {
  const schema = manifest.userConfig;
  if (!schema) return {};
  const out: PluginUserConfigValues = {};
  for (const [key, field] of Object.entries(schema)) {
    const userValue = userValues?.[key];
    const valid =
      userValue !== undefined &&
      typeof userValue === field.type &&
      (field.options === undefined ||
        (typeof userValue === "string" && field.options.includes(userValue)));
    if (valid) {
      out[key] = userValue as string | number | boolean;
    } else if (field.default !== undefined) {
      out[key] = field.default;
    }
  }
  return out;
}

/** Validate one prospective value against its declared field. Returns an
 * error message when invalid, null when acceptable. `null` values are not
 * passed here — deletion is always valid — callers handle reset separately. */
export function validatePluginUserConfigValue(
  field: { type: string; options?: string[] },
  key: string,
  value: string | number | boolean,
): string | null {
  if (typeof value !== field.type) {
    return `value for "${key}" must be of type ${field.type}`;
  }
  if (field.options !== undefined && (typeof value !== "string" || !field.options.includes(value))) {
    return `value for "${key}" must be one of: ${field.options.join(", ")}`;
  }
  return null;
}

/** Apply one set-or-reset write to a user-config object's pluginConfig
 * namespace, in place. `value: null` deletes the key; empty namespaces are
 * cleaned up so the file never accumulates hollow objects. */
export function applyPluginUserConfigWrite(
  raw: Record<string, unknown>,
  plugin: string,
  key: string,
  value: string | number | boolean | null,
): void {
  const mutable = raw as Record<string, unknown> & {
    pluginConfig?: Record<string, Record<string, string | number | boolean>>;
  };
  const pluginConfig = { ...(mutable.pluginConfig ?? {}) };
  const values = { ...(pluginConfig[plugin] ?? {}) };
  if (value === null) delete values[key];
  else values[key] = value;
  if (Object.keys(values).length > 0) pluginConfig[plugin] = values;
  else delete pluginConfig[plugin];
  if (Object.keys(pluginConfig).length > 0) mutable.pluginConfig = pluginConfig;
  else delete mutable.pluginConfig;
}
