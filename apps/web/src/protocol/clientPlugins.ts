import type { PluginCapabilityReport } from "@codepilot/core";

import type { ClientRpcHost } from "./clientTypes.js";

/** Engine (CLI/daemon) update channel — not the IDE plugin / VSIX. */
export async function checkEngineUpdate(host: ClientRpcHost): Promise<{
  engine: {
    channel: "engine";
    current: string;
    latest: string | null;
    available: boolean;
    tag?: string;
    installRoot: string | null;
    canAutoApply: boolean;
  };
}> {
  return host.wire.systemUpdateCheck({});
}

export async function applyEngineUpdate(host: ClientRpcHost): Promise<{
  applied: boolean;
  version: string;
  message?: string;
}> {
  return host.wire.systemUpdateApply({});
}

export async function mintRemotePairing(
  host: ClientRpcHost,
  opts: {
    serveUrl: string;
    cwd?: string;
    cwds?: string[];
    sessionId?: string;
  },
): Promise<{
  code: string;
  url: string;
  qrPayload: string;
  expiresAt: number;
  qrDataUrl: string;
  rewritten?: boolean;
  warning?: string;
  lanIp?: string;
}> {
  return host.wire.remotePairMint(opts);
}

export async function listMcpMarkets(host: ClientRpcHost): Promise<{
  markets: Array<{
    id: string;
    name: string;
    description: string;
    url: string;
  }>;
}> {
  return host.wire.mcpMarkets({});
}

export async function installMcpJson(
  host: ClientRpcHost,
  json: string,
  name?: string,
): Promise<{
  mcpConfigPath: string;
  names: string[];
  message: string;
}> {
  return host.wire.mcpInstallJson({ json, name });
}

export async function listInstalledMcp(host: ClientRpcHost): Promise<{
  servers: Array<{
    name: string;
    enabled: boolean;
    summary: string;
    command?: string;
    url?: string;
    type?: string;
  }>;
}> {
  return host.wire.mcpList({});
}

export async function setMcpEnabled(host: ClientRpcHost, name: string, enabled: boolean): Promise<{ name: string; enabled: boolean; message: string }> {
  return host.wire.mcpSetEnabled({ name, enabled });
}

export async function inspectMcp(
  host: ClientRpcHost,
  name: string,
): Promise<{
  name: string;
  connected: boolean;
  tools: Array<{ name: string; description: string }>;
  resources: Array<{ uri: string; name: string; description?: string }>;
  prompts: Array<{ name: string; description?: string }>;
  error?: string;
  needsAuth?: boolean;
}> {
  return host.wire.mcpInspect({ name });
}

export async function startMcpOauth(
  host: ClientRpcHost,
  name: string,
): Promise<{
  state: "idle" | "pending" | "authorized" | "error";
  url?: string;
  error?: string;
}> {
  return host.wire.mcpOauthStart({ name });
}

export async function mcpOauthStatus(
  host: ClientRpcHost,
  name: string,
): Promise<{
  state: "idle" | "pending" | "authorized" | "error";
  url?: string;
  error?: string;
}> {
  return host.wire.mcpOauthStatus({ name });
}

export async function cancelMcpOauth(host: ClientRpcHost, name: string): Promise<{ state: "idle" | "pending" | "authorized" | "error" }> {
  return host.wire.mcpOauthCancel({ name });
}

export async function listPluginMarket(
  host: ClientRpcHost,
  query?: string,
): Promise<{
  plugins: Array<{
    name: string;
    description: string;
    source: string;
    version?: string;
    author?: string;
    tags?: string[];
  }>;
  describe: Record<string, string>;
}> {
  return host.wire.pluginsMarket(query ? { query } : {});
}

export interface PluginUserConfigField {
  type: "string" | "number" | "boolean";
  title?: string;
  description?: string;
  default?: string | number | boolean;
  options?: string[];
}

export async function listInstalledPlugins(host: ClientRpcHost): Promise<{
  plugins: Array<{
    name: string;
    description: string;
    version: string;
    source: string;
    enabled: boolean;
    /** False when the plugin's hooks / MCP servers / runtime await approval. */
    trusted?: boolean;
    /** Manifest-declared user configuration schema, when the plugin has one. */
    userConfig?: Record<string, PluginUserConfigField>;
    /** Effective values after resolution: user setting or declared default. */
    userConfigValues?: Record<string, string | number | boolean>;
  }>;
}> {
  return host.wire.pluginsList({});
}

export async function setPluginUserConfig(host: ClientRpcHost, plugin: string, key: string, value: string | number | boolean | null): Promise<{ ok: true }> {
  return host.wire.pluginsSetUserConfig({ plugin, key, value });
}

export async function trustPlugin(host: ClientRpcHost, name: string): Promise<{ trusted: boolean }> {
  return host.wire.pluginsTrust({ name });
}

export async function inspectPlugin(host: ClientRpcHost, source: string): Promise<PluginCapabilityReport> {
  return host.wire.pluginsInspect({ source });
}

export async function installPlugin(host: ClientRpcHost, source: string, expectedHash: string, force?: boolean): Promise<{ name: string; path: string }> {
  return host.wire.pluginsInstall(force ? { source, expectedHash, force } : { source, expectedHash });
}

export async function uninstallPlugin(host: ClientRpcHost, name: string): Promise<{ removed: boolean }> {
  return host.wire.pluginsUninstall({ name });
}

export async function revokeAllRemote(host: ClientRpcHost): Promise<{ revoked: boolean }> {
  return host.wire.remoteRevokeAll({});
}

export async function listConnectors(
  host: ClientRpcHost,
  opts?: {
    q?: string;
    tab?: "all" | "installed" | "available";
    offset?: number;
    limit?: number;
  },
): Promise<{
  connectors: unknown[];
  total: number;
  offset: number;
  limit: number;
}> {
  return host.wire.connectorsList(opts ?? {});
}

export async function installConnector(
  host: ClientRpcHost,
  connectorId: string,
  values: Record<string, string>,
): Promise<{
  mcpName?: string;
  skillPath?: string;
  mcpConfigPath: string;
  message: string;
}> {
  return host.wire.connectorsInstall({ connectorId, values });
}

export async function updateConnector(
  host: ClientRpcHost,
  connectorId: string,
  values: Record<string, string>,
): Promise<{
  mcpName?: string;
  skillPath?: string;
  mcpConfigPath: string;
  message: string;
}> {
  return host.wire.connectorsUpdate({ connectorId, values });
}

export async function setConnectorEnabled(
  host: ClientRpcHost,
  connectorId: string,
  enabled: boolean,
): Promise<{ connectorId: string; enabled: boolean; message: string }> {
  return host.wire.connectorsSetEnabled({ connectorId, enabled });
}

export async function listSkills(
  host: ClientRpcHost,
  opts?: {
    q?: string;
    tab?: "all" | "installed" | "available";
    offset?: number;
    limit?: number;
  },
): Promise<{
  skills: Array<{
    name: string;
    description: string;
    state: "installed" | "available";
    enabled: boolean;
    source?: string;
    connectorId?: string;
    when?: string;
  }>;
  total: number;
  offset: number;
  limit: number;
}> {
  return host.wire.skillsList(opts ?? {});
}

export async function installSkill(host: ClientRpcHost, connectorId: string): Promise<{ skillPath: string; message: string }> {
  return host.wire.skillsInstall({ connectorId });
}

export async function installSkillArchive(
  host: ClientRpcHost,
  filename: string,
  dataBase64: string,
): Promise<{
  names: string[];
  replaced: string[];
  skillPaths: string[];
  message: string;
}> {
  return host.wire.skillsInstallArchive({ filename, dataBase64 });
}

/**
 * Install a skill from a git URL, remote archive URL, or local path (the
 * same source vector as plugin install). Complements the connector-catalog
 * and zip-upload paths with a "paste a repo/URL" entry.
 */
export async function installSkillSource(
  host: ClientRpcHost,
  source: string,
): Promise<{
  names: string[];
  replaced: string[];
  skillPaths: string[];
  message: string;
}> {
  return host.wire.skillsInstallSource({ source });
}

export async function setSkillEnabled(host: ClientRpcHost, name: string, enabled: boolean): Promise<{ name: string; enabled: boolean; message: string }> {
  return host.wire.skillsSetEnabled({ name, enabled });
}

export async function getSkillContent(
  host: ClientRpcHost,
  name: string,
): Promise<{
  name: string;
  markdown: string;
  path: string;
  source?: string;
  editablePath: string;
  readOnlySource: boolean;
  rootDir?: string;
  files?: string[];
}> {
  return host.wire.skillsGet({ name });
}

export async function getSkillFile(
  host: ClientRpcHost,
  name: string,
  relativePath: string,
): Promise<{
  name: string;
  relativePath: string;
  content: string;
  rootDir: string;
  readOnlySource: boolean;
}> {
  return host.wire.skillsGetFile({ name, relativePath });
}

export async function saveSkillContent(host: ClientRpcHost, name: string, markdown: string): Promise<{ name: string; path: string; message: string }> {
  return host.wire.skillsSave({ name, markdown });
}

export async function saveSkillFile(
  host: ClientRpcHost,
  name: string,
  relativePath: string,
  content: string,
): Promise<{ name: string; path: string; message: string }> {
  return host.wire.skillsSaveFile({ name, relativePath, content });
}

export async function skillCreatorPrompt(host: ClientRpcHost): Promise<{ prompt: string }> {
  return host.wire.skillsCreatorPrompt({});
}

export async function listScheduledTasks(host: ClientRpcHost): Promise<{ tasks: unknown[] }> {
  return host.wire.scheduleList({});
}

export async function addScheduledTask(
  host: ClientRpcHost,
  task: {
    title: string;
    prompt: string;
    cwd?: string;
    kind: "idle" | "once" | "daily" | "weekly" | "interval" | "cron";
    at?: string;
    daysOfWeek?: number[];
    cron?: string;
    timezone?: string;
    runAt?: number;
    everyMinutes?: number;
    idleAfterMs?: number;
    delivery?: "new_session" | { sessionId: string };
    paused?: boolean;
    endsAt?: number;
    model?: string;
    providerId?: string;
    agentMode?: "chat" | "plan" | "agent";
  },
): Promise<{ task: unknown }> {
  return host.wire.scheduleAdd(task);
}

export async function updateScheduledTask(
  host: ClientRpcHost,
  id: string,
  patch: {
    title?: string;
    prompt?: string;
    cwd?: string;
    at?: string;
    daysOfWeek?: number[];
    cron?: string;
    timezone?: string;
    runAt?: number;
    everyMinutes?: number;
    idleAfterMs?: number;
    delivery?: "new_session" | { sessionId: string };
    paused?: boolean;
    endsAt?: number;
    model?: string;
    providerId?: string;
    agentMode?: "chat" | "plan" | "agent";
    enabled?: boolean;
  },
): Promise<{ task: unknown }> {
  return host.wire.scheduleUpdate({ id, ...patch });
}

export async function removeScheduledTask(host: ClientRpcHost, id: string): Promise<{ removed: boolean }> {
  return host.wire.scheduleRemove({ id });
}

export async function listMemory(
  host: ClientRpcHost,
  cwd?: string,
): Promise<{
  entries: Array<{ scope: "project" | "user" | "progressive"; name: string; size: number; updatedAt: number; preview: string }>;
}> {
  return host.wire.memoryList(cwd ? { cwd } : {});
}

export async function deleteMemory(host: ClientRpcHost, scope: "project" | "user" | "progressive", name: string, cwd?: string): Promise<{ removed: boolean }> {
  return host.wire.memoryDelete({ ...(cwd ? { cwd } : {}), scope, name });
}
