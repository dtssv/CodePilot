/**
 * Plugins — distributable extensions (skills, agents, commands, hooks, MCP).
 * Discovered from <cwd>/.codepilot/plugins/ and ~/.codepilot/plugins/.
 * @module plugins
 */

export {
  describePluginCapabilities,
  inProcessRuntimeRefusal,
  pluginPermissionReport,
  pluginSensitiveTrusted,
  runtimeIsolationOf,
} from "./capabilities.js";
export {
  collectPluginProviderTemplates,
  discoverPlugins,
  mergePluginConfig,
  pluginDefaultRuntime,
  pluginResourcePaths,
  trustPlugin,
} from "./discover.js";
export {
  derivePluginName,
  inspectPluginSource,
  installPlugin,
  uninstallPlugin,
} from "./install.js";
export {
  describeMarketplaceEntry,
  fetchMarketplaceIndex,
  listPluginMarket,
  searchMarketplace,
} from "./marketplace.js";

export { initPluginRuntimes, loadPluginRuntimes } from "./runtime.js";
export type {
  DiscoverPluginsOptions,
  InitPluginRuntimesOptions,
  InstallOptions,
  MarketplaceEntry,
  Plugin,
  PluginCapabilityReport,
  PluginManifest,
  PluginPermission,
  PluginPermissionReport,
  PluginProviderTemplate,
  PluginRuntimeInit,
  PluginRuntimeIsolation,
  PluginRuntimeLoadResult,
  PluginTrustGate,
} from "./types.js";
export { PLUGIN_PERMISSIONS } from "./types.js";
