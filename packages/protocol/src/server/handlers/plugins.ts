import {
  applyPluginUserConfigWrite,
  describeMarketplaceEntry,
  discoverPlugins,
  inspectPluginSource,
  installPlugin,
  listPluginMarket,
  PluginTrustStore,
  pluginSensitiveTrusted,
  readUserConfigFile,
  resolvePluginUserConfig,
  searchMarketplace,
  trustPlugin,
  uninstallPlugin,
  validatePluginUserConfigValue,
  writeUserConfigFile,
} from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import type { ServerContext } from "../context.js";

export async function handlePluginsMarket(p: { query?: string | undefined }): Promise<{
  plugins: Awaited<ReturnType<typeof listPluginMarket>>;
  describe: Record<string, string>;
}> {
  const all = await listPluginMarket();
  const plugins = p?.query?.trim() ? searchMarketplace(all, p.query.trim()) : all;
  const describe: Record<string, string> = {};
  for (const e of plugins) describe[e.name] = describeMarketplaceEntry(e);
  return { plugins, describe };
}

export async function handlePluginsList(ctx: ServerContext): Promise<{
  plugins: Array<{
    name: string;
    description: string;
    version: string;
    source: string;
    enabled: boolean;
    trusted: boolean;
    /** Manifest-declared user configuration schema, when the plugin has one. */
    userConfig?:
      | Record<
          string,
          {
            type: "string" | "number" | "boolean";
            title?: string | undefined;
            description?: string | undefined;
            default?: string | number | boolean | undefined;
            options?: string[] | undefined;
          }
        >
      | undefined;
    /** Effective values after resolution: user setting or declared default. */
    userConfigValues?: Record<string, string | number | boolean> | undefined;
  }>;
}> {
  const discovered = await discoverPlugins(ctx.defaultCwd);
  const trust = new PluginTrustStore();
  await trust.load();
  const { raw } = await readUserConfigFile().catch(() => ({
    raw: {} as Record<string, unknown>,
  }));
  const stored =
    (
      raw as {
        pluginConfig?: Record<string, Record<string, string | number | boolean>> | undefined;
      }
    ).pluginConfig ?? {};
  return {
    plugins: [...discovered.values()].map((pl) => {
      const sensitive = !!(pl.manifest.hooks || pl.manifest.mcpServers || pl.manifest.runtime);
      const schema = pl.manifest.userConfig;
      return {
        name: pl.manifest.name,
        description: pl.manifest.description,
        version: pl.manifest.version,
        source: pl.source,
        enabled: pl.manifest.enabled !== false,
        trusted: !sensitive || pluginSensitiveTrusted(pl, trust),
        ...(schema
          ? {
              userConfig: schema,
              userConfigValues: resolvePluginUserConfig(pl.manifest, stored[pl.manifest.name]),
            }
          : {}),
      };
    }),
  };
}

/** Write one plugin userConfig value into the user config file. The write is
 * validated against the plugin's own declared schema — the RPC boundary is
 * untrusted input exactly like a hand-edited config file, so type and options
 * enforcement happens here, not just in the form. `value: null` resets the
 * key to the declared default. */
export async function handlePluginSetUserConfig(p: {
  plugin: string;
  key: string;
  value: string | number | boolean | null;
  cwd?: string | undefined;
}): Promise<{ ok: true }> {
  const discovered = await discoverPlugins(p.cwd ?? process.cwd());
  const plugin = [...discovered.values()].find((pl) => pl.manifest.name === p.plugin);
  if (!plugin) throw new RpcError(ErrorCode.InvalidParams, `unknown plugin: ${p.plugin}`);
  const field = plugin.manifest.userConfig?.[p.key];
  if (!field) {
    throw new RpcError(ErrorCode.InvalidParams, `plugin "${p.plugin}" declares no userConfig key "${p.key}"`);
  }
  if (p.value !== null) {
    const invalid = validatePluginUserConfigValue(field, p.key, p.value);
    if (invalid) throw new RpcError(ErrorCode.InvalidParams, invalid);
  }
  const { raw } = await readUserConfigFile();
  applyPluginUserConfigWrite(raw as Record<string, unknown>, p.plugin, p.key, p.value);
  await writeUserConfigFile(raw);
  return { ok: true };
}

export async function handlePluginsInspect(p: { source?: string | undefined }): Promise<Awaited<ReturnType<typeof inspectPluginSource>>> {
  if (!p?.source?.trim()) throw new RpcError(ErrorCode.InvalidParams, "source required");
  return inspectPluginSource(p.source.trim());
}

export async function handlePluginsInstall(p: {
  source?: string | undefined;
  force?: boolean | undefined;
  expectedHash?: string | undefined;
}): Promise<{ name: string; path: string }> {
  if (!p?.source?.trim()) throw new RpcError(ErrorCode.InvalidParams, "source required");
  const expectedHash = p.expectedHash?.trim();
  if (!expectedHash || !/^[0-9a-f]{64}$/.test(expectedHash)) {
    throw new RpcError(ErrorCode.InvalidParams, "expectedHash from plugins/inspect is required");
  }
  const path = await installPlugin(p.source.trim(), {
    force: p.force === true,
    // RPC install is user-initiated after inspect/confirm in the UI.
    consent: true,
    expectedHash,
  });
  return { name: path.split(/[/\\]/).filter(Boolean).pop() ?? "plugin", path };
}

export async function handlePluginsUninstall(ctx: ServerContext, p: { name?: string | undefined }): Promise<{ removed: boolean }> {
  if (!p?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  const removed = await uninstallPlugin(p.name.trim());
  if (removed) {
    // Live reclamation: the reconcile model is the disposer. Every session
    // reloads so the plugin's tools/hooks/commands/skills/MCP leave the
    // in-memory surface now rather than whenever someone reloads by hand.
    // Fire-and-forget per session — a stuck or failing reload must not hold
    // the uninstall RPC hostage, and each session isolates its own errors.
    for (const session of ctx.sessions.values()) {
      void Promise.resolve(session.lifecycle.reload()).catch(() => undefined);
    }
  }
  return { removed };
}

export async function handlePluginsTrust(ctx: ServerContext, p: { name?: string | undefined }): Promise<{ trusted: boolean }> {
  if (!p?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  const trusted = await trustPlugin(ctx.defaultCwd, p.name.trim());
  if (trusted) {
    // Approval completes the watch dev loop: the edit invalidated consent,
    // the user re-approved, and the reload now picks the bytes up — without
    // this, approval would wait for the next file change or a manual reload.
    // Same fire-and-forget shape as uninstall: busy sessions refuse, and a
    // stuck reload must never hold the RPC hostage.
    for (const session of ctx.sessions.values()) {
      void Promise.resolve(session.lifecycle.reload()).catch(() => undefined);
    }
  }
  return { trusted };
}
