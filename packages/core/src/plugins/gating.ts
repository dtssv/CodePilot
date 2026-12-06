import type { Plugin, PluginManifest, PluginPermission, PluginTrustGate } from "./types.js";

export function untrustedPluginMessage(p: Plugin, trust: PluginTrustGate | undefined): string {
  if (trust?.recorded && trust.recorded(p.manifest.name) === null) {
    return p.source === "project"
      ? `project plugin "${p.manifest.name}" (${p.path}) ships hooks / MCP servers / runtime code that you have not approved — skipped. Approve it with the plugins/trust RPC (Settings → Plugins) after reviewing it.`
      : `plugin "${p.manifest.name}" ships hooks / MCP servers / runtime code that you have not approved — skipped. Approve it with the plugins/trust RPC (Settings → Plugins) after reviewing it.`;
  }
  return `plugin "${p.manifest.name}" has changed on disk since you approved it — its hooks, MCP servers and runtime are disabled until you re-confirm the plugin (its sensitive content no longer matches the approved fingerprint).`;
}

/** Whether a plugin may contribute the given gated capability.
 * When `strict` is true, plugins that omit `manifest.permissions` are denied
 * sensitive capabilities by default instead of falling back to legacy allow. */
export function allowsCapability(
  manifest: PluginManifest,
  cap: PluginPermission,
  strict = false,
): boolean {
  if (!Array.isArray(manifest.permissions)) return !strict;
  return manifest.permissions.includes(cap);
}