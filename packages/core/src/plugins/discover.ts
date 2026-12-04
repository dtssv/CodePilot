import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { PROVIDER_NAMES } from "../types.js";
import { pluginContentHash, PluginTrustStore } from "./plugins-trust.js";
import { pluginSensitiveTrusted } from "./capabilities.js";
import { allowsCapability, untrustedPluginMessage } from "./gating.js";
import type {
  DiscoverPluginsOptions,
  Plugin,
  PluginManifest,
  PluginPermission,
  PluginProviderTemplate,
  PluginTrustGate,
} from "./types.js";
import { openTrustStore, resolveProjectTrust } from "../trust/projectTrust.js";

/**
 * Discover plugins from project + user sources. Project plugins take
 * precedence over user plugins with the same name. Disabled plugins
 * (`enabled: false` in the manifest) are skipped.
 */
export async function discoverPlugins(
  cwd: string,
  opts: DiscoverPluginsOptions = {}
): Promise<Map<string, Plugin>> {
  const projectDir = opts.projectDir ?? join(cwd, ".codepilot", "plugins");
  const userDir = opts.userDir ?? join(homedir(), ".codepilot", "plugins");
  const out = new Map<string, Plugin>();

 // User plugins first (lower priority), then project plugins overwrite.
  // Project plugins load only for trusted projects — the per-plugin consent
  // and content-hash gates stay in force beneath as defense-in-depth.
  const projectTrusted = opts.trusted ?? (await resolveProjectTrust({ cwd, store: openTrustStore() }));
  const sources: Array<["user" | "project", string]> = projectTrusted
    ? [["user", userDir], ["project", projectDir]]
    : [["user", userDir]];
  for (const [source, dir] of sources) {
    const found = await scanPluginsDir(dir, source);
    for (const p of found) {
      if (p.manifest.enabled === false) continue;
      out.set(p.manifest.name, p);
    }
  }
  return out;
}

async function scanPluginsDir(
  dir: string,
  source: "project" | "user"
): Promise<Plugin[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const out: Plugin[] = [];
  for (const name of entries) {
    const pluginDir = join(dir, name);
    try {
      const st = await stat(pluginDir);
      if (!st.isDirectory()) continue;
      const manifestPath = join(pluginDir, "plugin.json");
      if (!existsSync(manifestPath)) continue;
      const text = await readFile(manifestPath, "utf-8");
      const manifest = JSON.parse(text) as PluginManifest;
      if (!manifest.name || !manifest.description || !manifest.version) continue;
      out.push({
        manifest,
        path: pluginDir,
        source,
        paths: {
          skills: join(pluginDir, "skills"),
          agents: join(pluginDir, "agents"),
          commands: join(pluginDir, "commands"),
        },
      });
    } catch {
 /* skip unreadable/malformed plugin */
    }
  }
  return out;
}

/** Record approval of a discovered plugin's current sensitive content. */
export async function trustPlugin(
  cwd: string,
  name: string,
  store: PluginTrustStore = new PluginTrustStore(),
): Promise<boolean> {
  const p = (await discoverPlugins(cwd)).get(name);
  if (!p) return false;
  await store.record(name, pluginContentHash(p.manifest, p.path));
  return true;
}

/**
 * Collect resource directories from discovered plugins (project before user).
 * Pass to `discoverSkills`/`discoverCustomAgents`/`discoverSlashCommands`
 * as `extraDirs`. Untrusted plugins (content drift / unapproved project) are
 * skipped the same way hooks/MCP/runtime are gated in {@link mergePluginConfig}.
 */
export function pluginResourcePaths(
  plugins: Map<string, Plugin>,
  onWarn: (message: string) => void = () => {},
  trust?: PluginTrustGate,
): { skills: string[]; agents: string[]; commands: string[] } {
  const skills: string[] = [];
  const agents: string[] = [];
  const commands: string[] = [];
  const warned = new Set<string>();
  for (const p of plugins.values()) {
    if (trust) {
      const ok = pluginSensitiveTrusted(p, trust);
      if (!ok) {
        if (!warned.has(p.manifest.name)) {
          warned.add(p.manifest.name);
          onWarn(untrustedPluginMessage(p, trust));
        }
        continue;
      }
    }
    if (existsSync(p.paths.skills)) skills.push(p.paths.skills);
    if (existsSync(p.paths.agents)) agents.push(p.paths.agents);
    if (existsSync(p.paths.commands)) commands.push(p.paths.commands);
  }
  return { skills, agents, commands };
}

/**
 * Collect provider templates from discovered plugins (pure data, no code).
 * Ids namespaced `<plugin>/<id>`; invalid ones are skipped. Feed to
 * {@link listProviderTemplates} as an overlay.
 */
export async function collectPluginProviderTemplates(
  cwd: string,
  opts: DiscoverPluginsOptions = {},
): Promise<PluginProviderTemplate[]> {
  const plugins = await discoverPlugins(cwd, opts);
  const out: PluginProviderTemplate[] = [];
  for (const p of plugins.values()) {
    const templates = p.manifest.providerTemplates;
    if (!Array.isArray(templates)) continue;
    for (const t of templates) {
      if (!t || typeof t !== "object") continue;
      if (!t.id || !t.displayName || !t.provider) continue;
      // Skip templates naming an unsupported provider adapter.
      if (!(PROVIDER_NAMES as readonly string[]).includes(t.provider)) continue;
      out.push({
        ...t,
        // Namespace so plugin templates can't shadow built-ins or each other.
        id: `${p.manifest.name}/${t.id}`,
        displayName: t.displayName,
      });
    }
  }
  return out;
}

/**
 * Merge plugin hooks and MCP server configs into a session config (new object).
 * Enforced plugins refuse undeclared capabilities (fail-closed, via `onWarn`);
 * plugins without a `permissions` field keep legacy no-gating behaviour.
 */
export function mergePluginConfig(
  config: Record<string, unknown>,
  plugins: Map<string, Plugin>,
  onWarn: (message: string) => void = () => {},
  /** Optional content-trust gate (see {@link pluginSensitiveTrusted}): drifted
   * user plugins and unapproved project plugins have their hooks / MCP servers
   * skipped until confirmed. */
  trust?: PluginTrustGate,
  /** When true, plugins omitting `manifest.permissions` are denied gated capabilities. */
  strictPermissions = false,
): Record<string, unknown> {
  const merged = { ...config };
  const deny = (name: string, cap: PluginPermission): void =>
    onWarn(
      `plugin "${name}" ships ${cap === "mcp" ? "MCP servers" : cap} but did not declare the "${cap}" permission — skipped. Add "${cap}" to the plugin's permissions to allow it.`,
    );
  // A plugin whose fingerprinted content changed since consent: its sensitive
  // components are untrusted until re-confirmed. Warn once per plugin.
  const warnedDrift = new Set<string>();
  const contentTrusted = (p: Plugin): boolean => {
    const ok = pluginSensitiveTrusted(p, trust);
    if (!ok && !warnedDrift.has(p.manifest.name)) {
      warnedDrift.add(p.manifest.name);
      onWarn(untrustedPluginMessage(p, trust));
    }
    return ok;
  };

 // Merge hooks (gated by the "hooks" permission).
  const hooks = { ...(merged.hooks as Record<string, unknown[]> ?? {}) };
  let hooksChanged = false;
  for (const p of plugins.values()) {
    if (!p.manifest.hooks || Object.keys(p.manifest.hooks).length === 0) continue;
    if (!contentTrusted(p)) continue;
    if (!allowsCapability(p.manifest, "hooks", strictPermissions)) {
      deny(p.manifest.name, "hooks");
      continue;
    }
    for (const [event, entries] of Object.entries(p.manifest.hooks)) {
      if (Array.isArray(entries)) {
        const annotated = entries.map((entry) =>
          entry && typeof entry === "object" && !Array.isArray(entry)
            ? {
                ...(entry as Record<string, unknown>),
                provenance: {
                  kind: "plugin",
                  name: p.manifest.name,
                  path: p.path,
                },
              }
            : entry,
        );
        hooks[event] = [...(hooks[event] ?? []), ...annotated];
        hooksChanged = true;
      }
    }
  }
  if (hooksChanged) merged.hooks = hooks;
 // Merge MCP servers (gated by the "mcp" permission). User-declared names win;
 // plugins may only add servers the user/config did not already define.
  const userMcpKeys = new Set(
    Object.keys((merged.mcpServers as Record<string, unknown> | undefined) ?? {}),
  );
  const mcpServers = { ...(merged.mcpServers as Record<string, unknown> ?? {}) };
  let mcpChanged = false;
  for (const p of plugins.values()) {
    if (!p.manifest.mcpServers || Object.keys(p.manifest.mcpServers).length === 0) continue;
    if (!contentTrusted(p)) continue;
    if (!allowsCapability(p.manifest, "mcp", strictPermissions)) {
      deny(p.manifest.name, "mcp");
      continue;
    }
    for (const [name, cfg] of Object.entries(p.manifest.mcpServers)) {
      if (userMcpKeys.has(name)) {
        onWarn(
          `plugin "${p.manifest.name}" MCP server "${name}" skipped — user/config already defines that name`,
        );
        continue;
      }
      mcpServers[name] = cfg;
      mcpChanged = true;
    }
  }
  if (mcpChanged) merged.mcpServers = mcpServers;
 // Runtime: a plugin may declare itself the session runtime (`default: true`),
 // gated by the "runtime" permission. Drop runtime-bearing plugins that
 // didn't declare it before resolving the default, so an undeclared runtime
 // can neither become the default nor be referenced.
  const runtimeAllowed = new Map<string, Plugin>();
  for (const [key, p] of plugins) {
    // A runtime-bearing plugin whose content drifted is untrusted — check trust
    // before capability gating so unapproved plugins report trust refusal first.
    if (p.manifest.runtime !== undefined && !contentTrusted(p)) continue;
    if (p.manifest.runtime !== undefined && !allowsCapability(p.manifest, "runtime", strictPermissions)) {
      deny(p.manifest.name, "runtime");
      continue;
    }
    runtimeAllowed.set(key, p);
  }
  const pluginDefault = pluginDefaultRuntime(runtimeAllowed, merged.runtime as string | undefined);
  if (pluginDefault !== undefined) merged.runtime = pluginDefault;
  return merged;
}

/**
 * The runtime name a plugin declared as session default (`runtime.default
 * === true`), or undefined. Conflicting defaults throw. `registered` resolves
 * a manifest omitting `runtime.name` from the factory post-import.
 */
export function pluginDefaultRuntime(
  plugins: Map<string, Plugin>,
  existing?: string,
  registered?: Map<string, string>
): string | undefined {
  let chosen: string | undefined;
  for (const p of plugins.values()) {
    const rt = p.manifest.runtime;
    if (!rt || typeof rt === "string" || rt.default !== true) continue;
    const name = registered?.get(p.manifest.name) ?? rt.name ?? p.manifest.name;
    const conflict = chosen ?? existing;
    if (conflict !== undefined) {
      throw new Error(
        `multiple plugins declare a default runtime: "${conflict}" (config) vs ` +
        `"${name}" (plugin ${p.manifest.name}). Set config.runtime explicitly to disambiguate.`
      );
    }
    chosen = name;
  }
  return chosen;
}