// Method surface of CodepilotClient split out of client.ts: workspace, git,
// plugin/MCP/skill/scheduling, and session wrappers. Every call delegates to
// the typed method modules over the connection's RPC host.

import type { PluginCapabilityReport } from "@codepilot/core";
import * as clientPlugins from "./clientPlugins.js";
import * as clientSession from "./clientSession.js";
import type { ClientRpcHost } from "./clientTypes.js";
import * as clientWorkspace from "./clientWorkspace.js";

/** Base class for CodepilotClient's method groups; the concrete client owns
 * the live connection and hands each wrapper an RPC host bound to it. */
export abstract class ClientSurfaceMethods {
  protected abstract rpcHost(): ClientRpcHost;

  /** List slash commands for the `/` menu (shared built-ins + md commands).
   * `kind` tells local actions ("local") apart from prompt-expanding markdown
   * commands ("prompt") without a hard-coded name list. */
  async commandsList(cwd?: string): Promise<{
    commands: Array<{
      name: string;
      description: string;
      argumentHint?: string;
      source: "builtin" | "project" | "user" | "plugin" | "mcp";
      kind: "local" | "prompt";
    }>;
    warnings: string[];
  }> {
    return clientWorkspace.commandsList(this.rpcHost(), cwd);
  }

  async commandsExpand(
    name: string,
    args?: string,
    cwd?: string,
  ): Promise<{
    prompt: string;
    model?: string;
    allowedTools?: string[];
    source: "builtin" | "project" | "user" | "plugin" | "mcp";
  }> {
    return clientWorkspace.commandsExpand(this.rpcHost(), name, args, cwd);
  }

  /** `@`-mention completion candidates (file/dir/mcp/git/skill). */
  async workspaceComplete(
    query: string,
    opts: {
      kinds?: Array<"file" | "dir" | "mcp" | "git" | "skill">;
      maxResults?: number;
      cwd?: string;
    } = {},
  ): Promise<{
    candidates: Array<{
      kind: "file" | "dir" | "mcp" | "git" | "skill";
      value: string;
      label: string;
      detail?: string;
    }>;
    truncated?: boolean;
  }> {
    return clientWorkspace.workspaceComplete(this.rpcHost(), query, opts);
  }

  /** Subscribe to debounced disk-change notifications for a directory. */
  async watchWorkspace(path = ".", cwd?: string): Promise<{ watching: boolean; path: string }> {
    return clientWorkspace.watchWorkspace(this.rpcHost(), path, cwd);
  }

  async gitDiff(path?: string, staged = false, cwd?: string): Promise<{ path?: string; diff: string; truncated: boolean }> {
    return clientWorkspace.gitDiff(this.rpcHost(), path, staged, cwd);
  }

  async gitStatus(cwd?: string): Promise<{
    branch: string;
    files: Array<{
      path: string;
      index: string;
      worktree: string;
      status: string;
    }>;
  }> {
    return clientWorkspace.gitStatus(this.rpcHost(), cwd);
  }

  async gitBranches(cwd?: string): Promise<{
    current: string;
    branches: Array<{
      name: string;
      current: boolean;
      upstream?: string;
      ahead?: number;
      behind?: number;
    }>;
    tags: string[];
    detached: boolean;
  }> {
    return clientWorkspace.gitBranches(this.rpcHost(), cwd);
  }

  async gitInit(cwd?: string): Promise<{ ok: boolean; output: string }> {
    return clientWorkspace.gitInit(this.rpcHost(), cwd);
  }

  async gitStage(paths?: string[], cwd?: string): Promise<{ ok: boolean; output: string }> {
    return clientWorkspace.gitStage(this.rpcHost(), paths, cwd);
  }

  async gitUnstage(paths?: string[], cwd?: string): Promise<{ ok: boolean; output: string }> {
    return clientWorkspace.gitUnstage(this.rpcHost(), paths, cwd);
  }

  async gitCommit(message: string, all = false, cwd?: string): Promise<{ ok: boolean; output: string }> {
    return clientWorkspace.gitCommit(this.rpcHost(), message, all, cwd);
  }

  async gitPush(opts: { remote?: string; branch?: string; setUpstream?: boolean; cwd?: string } = {}): Promise<{ ok: boolean; output: string }> {
    return clientWorkspace.gitPush(this.rpcHost(), opts);
  }

  async gitPull(opts: { remote?: string; branch?: string; cwd?: string } = {}): Promise<{ ok: boolean; output: string }> {
    return clientWorkspace.gitPull(this.rpcHost(), opts);
  }

  async gitFetch(cwd?: string): Promise<{ ok: boolean; output: string }> {
    return clientWorkspace.gitFetch(this.rpcHost(), cwd);
  }

  async gitCheckout(branch: string, create = false, cwd?: string): Promise<{ ok: boolean; output: string }> {
    return clientWorkspace.gitCheckout(this.rpcHost(), branch, create, cwd);
  }

  async gitCommitMessage(cwd?: string, sessionId?: string): Promise<{ message: string }> {
    return clientWorkspace.gitCommitMessage(this.rpcHost(), cwd, sessionId);
  }

  async writeWorkspace(
    path: string,
    content: string,
    expectedSize?: number,
    expectedHash?: string,
    cwd?: string,
  ): Promise<{ path: string; size: number; hash: string }> {
    return clientWorkspace.writeWorkspace(this.rpcHost(), path, content, expectedSize, expectedHash, cwd);
  }

  async searchWorkspace(
    query: string,
    path = ".",
    maxResults = 100,
    cwd?: string,
  ): Promise<{
    matches: Array<{ path: string; line: number; text: string }>;
    truncated: boolean;
  }> {
    return clientWorkspace.searchWorkspace(this.rpcHost(), query, path, maxResults, cwd);
  }

  async readWorkspace(
    path: string,
    cwd?: string,
  ): Promise<{
    path: string;
    content: string;
    size: number;
    hash: string;
    truncated: boolean;
    encoding?: "utf8" | "base64";
    mediaType?: string;
    /** `"directory"` when `path` is a folder: `content` is empty and `entries`
     * holds one level of the listing (the preview renders it as a file list). */
    kind?: "file" | "directory";
    entries?: Array<{
      name: string;
      path: string;
      kind: "file" | "directory";
      size?: number;
    }>;
  }> {
    return clientWorkspace.readWorkspace(this.rpcHost(), path, cwd);
  }

  /** Resolve a (bare/relative) path to an absolute one the host can open,
   * using the server's workspace basename fallback. */
  async resolveWorkspace(
    path: string,
    cwd?: string,
  ): Promise<{
    path: string;
    absolute: string;
    exists: boolean;
  }> {
    return clientWorkspace.resolveWorkspace(this.rpcHost(), path, cwd);
  }

  /** Engine (CLI/daemon) update channel — not the IDE plugin / VSIX. */
  async checkEngineUpdate(): Promise<{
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
    return clientPlugins.checkEngineUpdate(this.rpcHost());
  }

  async applyEngineUpdate(): Promise<{
    applied: boolean;
    version: string;
    message?: string;
  }> {
    return clientPlugins.applyEngineUpdate(this.rpcHost());
  }

  async mintRemotePairing(opts: { serveUrl: string; cwd?: string; cwds?: string[]; sessionId?: string }): Promise<{
    code: string;
    url: string;
    qrPayload: string;
    expiresAt: number;
    qrDataUrl: string;
    rewritten?: boolean;
    warning?: string;
    lanIp?: string;
  }> {
    return clientPlugins.mintRemotePairing(this.rpcHost(), opts);
  }

  async listMcpMarkets(): Promise<{
    markets: Array<{
      id: string;
      name: string;
      description: string;
      url: string;
    }>;
  }> {
    return clientPlugins.listMcpMarkets(this.rpcHost());
  }

  async installMcpJson(
    json: string,
    name?: string,
  ): Promise<{
    mcpConfigPath: string;
    names: string[];
    message: string;
  }> {
    return clientPlugins.installMcpJson(this.rpcHost(), json, name);
  }

  async listInstalledMcp(): Promise<{
    servers: Array<{
      name: string;
      enabled: boolean;
      summary: string;
      command?: string;
      url?: string;
      type?: string;
    }>;
  }> {
    return clientPlugins.listInstalledMcp(this.rpcHost());
  }

  async setMcpEnabled(name: string, enabled: boolean): Promise<{ name: string; enabled: boolean; message: string }> {
    return clientPlugins.setMcpEnabled(this.rpcHost(), name, enabled);
  }

  async inspectMcp(name: string): Promise<{
    name: string;
    connected: boolean;
    tools: Array<{ name: string; description: string }>;
    resources: Array<{ uri: string; name: string; description?: string }>;
    prompts: Array<{ name: string; description?: string }>;
    error?: string;
    needsAuth?: boolean;
  }> {
    return clientPlugins.inspectMcp(this.rpcHost(), name);
  }

  async startMcpOauth(name: string): Promise<{
    state: "idle" | "pending" | "authorized" | "error";
    url?: string;
    error?: string;
  }> {
    return clientPlugins.startMcpOauth(this.rpcHost(), name);
  }

  async mcpOauthStatus(name: string): Promise<{
    state: "idle" | "pending" | "authorized" | "error";
    url?: string;
    error?: string;
  }> {
    return clientPlugins.mcpOauthStatus(this.rpcHost(), name);
  }

  async cancelMcpOauth(name: string): Promise<{ state: "idle" | "pending" | "authorized" | "error" }> {
    return clientPlugins.cancelMcpOauth(this.rpcHost(), name);
  }

  async listPluginMarket(query?: string): Promise<{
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
    return clientPlugins.listPluginMarket(this.rpcHost(), query);
  }

  async listInstalledPlugins(): Promise<{
    plugins: Array<{
      name: string;
      description: string;
      version: string;
      source: string;
      enabled: boolean;
      /** False when the plugin's hooks / MCP servers / runtime await approval. */
      trusted?: boolean;
      userConfig?: Record<string, clientPlugins.PluginUserConfigField>;
      userConfigValues?: Record<string, string | number | boolean>;
    }>;
  }> {
    return clientPlugins.listInstalledPlugins(this.rpcHost());
  }

  async trustPlugin(name: string): Promise<{ trusted: boolean }> {
    return clientPlugins.trustPlugin(this.rpcHost(), name);
  }

  async inspectPlugin(source: string): Promise<PluginCapabilityReport> {
    return clientPlugins.inspectPlugin(this.rpcHost(), source);
  }

  async installPlugin(source: string, expectedHash: string, force?: boolean): Promise<{ name: string; path: string }> {
    return clientPlugins.installPlugin(this.rpcHost(), source, expectedHash, force);
  }

  async uninstallPlugin(name: string): Promise<{ removed: boolean }> {
    return clientPlugins.uninstallPlugin(this.rpcHost(), name);
  }

  async setPluginUserConfig(plugin: string, key: string, value: string | number | boolean | null): Promise<{ ok: true }> {
    return clientPlugins.setPluginUserConfig(this.rpcHost(), plugin, key, value);
  }

  async revokeAllRemote(): Promise<{ revoked: boolean }> {
    return clientPlugins.revokeAllRemote(this.rpcHost());
  }

  async initWorkspace(opts?: { force?: boolean; filename?: "AGENTS.md" | "CODEPILOT.md" }): Promise<{ path: string; created: boolean; skipped: boolean }> {
    return clientWorkspace.initWorkspace(this.rpcHost(), opts);
  }

  async undoSession(sessionId: string): Promise<{ restored: string[]; deleted: string[]; label: string }> {
    return clientSession.undoSession(this.rpcHost(), sessionId);
  }

  async redoSession(sessionId: string): Promise<{ restored: string[]; deleted: string[]; label: string }> {
    return clientSession.redoSession(this.rpcHost(), sessionId);
  }

  async rewindTargets(sessionId: string): Promise<Array<{ messageId: string; text: string; ts?: number }>> {
    return clientSession.rewindTargets(this.rpcHost(), sessionId);
  }

  async rewindSession(
    sessionId: string,
    opts?: { messageId?: string; files?: boolean },
  ): Promise<{
    messageId: string;
    text: string;
    turns: number;
    restored: string[];
    deleted: string[];
  }> {
    return clientSession.rewindSession(this.rpcHost(), sessionId, opts);
  }

  async gcSessionArtifacts(
    sessionId: string,
    dryRun?: boolean,
  ): Promise<{
    removed: number;
    bytesReclaimed: number;
    scanned: number;
    referenced: number;
  }> {
    return clientSession.gcSessionArtifacts(this.rpcHost(), sessionId, dryRun);
  }

  async sessionIntrospectionInvocationLedger(sessionId: string): Promise<{
    entries: import("@codepilot/core").ToolInvocationLedgerEntry[];
  }> {
    return clientSession.sessionIntrospectionInvocationLedger(this.rpcHost(), sessionId);
  }

  async sessionSubagentList(sessionId: string): Promise<{ jobs: import("@codepilot/core").BackgroundSubagentJob[] }> {
    return clientSession.sessionSubagentList(this.rpcHost(), sessionId);
  }

  async sessionSubagentWait(sessionId: string, subagentSessionId: string): Promise<{ job: import("@codepilot/core").BackgroundSubagentJob | null }> {
    return clientSession.sessionSubagentWait(this.rpcHost(), sessionId, subagentSessionId);
  }

  async sessionSubagentInterrupt(
    sessionId: string,
    subagentSessionId: string,
  ): Promise<{
    interrupted: boolean;
    job: import("@codepilot/core").BackgroundSubagentJob | null;
  }> {
    return clientSession.sessionSubagentInterrupt(this.rpcHost(), sessionId, subagentSessionId);
  }

  async exportSessionTranscript(
    sessionId: string,
    format?: "markdown" | "jsonl" | "invocations" | "html",
  ): Promise<{
    format: "markdown" | "jsonl" | "invocations" | "html";
    body: string;
    suggestedName: string;
  }> {
    return clientSession.exportSessionTranscript(this.rpcHost(), sessionId, format);
  }

  async startSessionGoal(sessionId: string, objective: string, maxRounds?: number): Promise<{ accepted: true; running: boolean }> {
    return clientSession.startSessionGoal(this.rpcHost(), sessionId, objective, maxRounds);
  }

  async setPermissionMode(sessionId: string, mode: import("@codepilot/core").PermissionMode): Promise<{ mode: import("@codepilot/core").PermissionMode }> {
    return clientSession.setPermissionMode(this.rpcHost(), sessionId, mode);
  }

  async setPreset(
    sessionId: string,
    preset: import("@codepilot/core").PermissionPresetName,
  ): Promise<{
    preset: import("@codepilot/core").PermissionPresetName;
    permissionMode: import("@codepilot/core").PermissionMode;
    sandbox: import("./clientTypes.js").SandboxStatusInfo;
  }> {
    return clientSession.setPreset(this.rpcHost(), sessionId, preset);
  }

  async getSandboxStatus(sessionId: string): Promise<{
    sandbox: import("./clientTypes.js").SandboxStatusInfo;
  }> {
    return clientSession.getSandboxStatus(this.rpcHost(), sessionId);
  }

  async getEnvironment(sessionId: string): Promise<import("@codepilot/protocol").SessionGetEnvironmentResult> {
    return clientSession.getEnvironment(this.rpcHost(), sessionId);
  }

  async describeSessionHooks(sessionId: string): Promise<{ text: string }> {
    return clientSession.describeSessionHooks(this.rpcHost(), sessionId);
  }

  async describeSessionAgents(opts?: { sessionId?: string; cwd?: string }): Promise<{ text: string }> {
    return clientSession.describeSessionAgents(this.rpcHost(), opts);
  }

  async listConnectors(opts?: { q?: string; tab?: "all" | "installed" | "available"; offset?: number; limit?: number }): Promise<{
    connectors: unknown[];
    total: number;
    offset: number;
    limit: number;
  }> {
    return clientPlugins.listConnectors(this.rpcHost(), opts);
  }

  async installConnector(
    connectorId: string,
    values: Record<string, string>,
  ): Promise<{
    mcpName?: string;
    skillPath?: string;
    mcpConfigPath: string;
    message: string;
  }> {
    return clientPlugins.installConnector(this.rpcHost(), connectorId, values);
  }

  async updateConnector(
    connectorId: string,
    values: Record<string, string>,
  ): Promise<{
    mcpName?: string;
    skillPath?: string;
    mcpConfigPath: string;
    message: string;
  }> {
    return clientPlugins.updateConnector(this.rpcHost(), connectorId, values);
  }

  async setConnectorEnabled(connectorId: string, enabled: boolean): Promise<{ connectorId: string; enabled: boolean; message: string }> {
    return clientPlugins.setConnectorEnabled(this.rpcHost(), connectorId, enabled);
  }

  async listSkills(opts?: { q?: string; tab?: "all" | "installed" | "available"; offset?: number; limit?: number }): Promise<{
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
    return clientPlugins.listSkills(this.rpcHost(), opts);
  }

  async installSkill(connectorId: string): Promise<{ skillPath: string; message: string }> {
    return clientPlugins.installSkill(this.rpcHost(), connectorId);
  }

  async installSkillArchive(
    filename: string,
    dataBase64: string,
  ): Promise<{
    names: string[];
    replaced: string[];
    skillPaths: string[];
    message: string;
  }> {
    return clientPlugins.installSkillArchive(this.rpcHost(), filename, dataBase64);
  }

  /**
   * Install a skill from a git URL, remote archive URL, or local path (the
   * same source vector as plugin install). Complements the connector-catalog
   * and zip-upload paths with a "paste a repo/URL" entry.
   */
  async installSkillSource(source: string): Promise<{
    names: string[];
    replaced: string[];
    skillPaths: string[];
    message: string;
  }> {
    return clientPlugins.installSkillSource(this.rpcHost(), source);
  }

  async setSkillEnabled(name: string, enabled: boolean): Promise<{ name: string; enabled: boolean; message: string }> {
    return clientPlugins.setSkillEnabled(this.rpcHost(), name, enabled);
  }

  async getSkillContent(name: string): Promise<{
    name: string;
    markdown: string;
    path: string;
    source?: string;
    editablePath: string;
    readOnlySource: boolean;
    rootDir?: string;
    files?: string[];
  }> {
    return clientPlugins.getSkillContent(this.rpcHost(), name);
  }

  async getSkillFile(
    name: string,
    relativePath: string,
  ): Promise<{
    name: string;
    relativePath: string;
    content: string;
    rootDir: string;
    readOnlySource: boolean;
  }> {
    return clientPlugins.getSkillFile(this.rpcHost(), name, relativePath);
  }

  async saveSkillContent(name: string, markdown: string): Promise<{ name: string; path: string; message: string }> {
    return clientPlugins.saveSkillContent(this.rpcHost(), name, markdown);
  }

  async saveSkillFile(name: string, relativePath: string, content: string): Promise<{ name: string; path: string; message: string }> {
    return clientPlugins.saveSkillFile(this.rpcHost(), name, relativePath, content);
  }

  async skillCreatorPrompt(): Promise<{ prompt: string }> {
    return clientPlugins.skillCreatorPrompt(this.rpcHost());
  }

  async provisionSandboxNetwork(): Promise<{ ok: boolean; message: string }> {
    return this.rpcHost().wire.sandboxProvision({});
  }

  async listScheduledTasks(): Promise<{ tasks: unknown[] }> {
    return clientPlugins.listScheduledTasks(this.rpcHost());
  }

  async addScheduledTask(task: {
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
  }): Promise<{ task: unknown }> {
    return clientPlugins.addScheduledTask(this.rpcHost(), task);
  }

  async updateScheduledTask(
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
    return clientPlugins.updateScheduledTask(this.rpcHost(), id, patch);
  }

  async removeScheduledTask(id: string): Promise<{ removed: boolean }> {
    return clientPlugins.removeScheduledTask(this.rpcHost(), id);
  }

  async listMemory(cwd?: string): Promise<{
    entries: Array<{ scope: "project" | "user" | "progressive"; name: string; size: number; updatedAt: number; preview: string }>;
  }> {
    return clientPlugins.listMemory(this.rpcHost(), cwd);
  }

  async deleteMemory(scope: "project" | "user" | "progressive", name: string, cwd?: string): Promise<{ removed: boolean }> {
    return clientPlugins.deleteMemory(this.rpcHost(), scope, name, cwd);
  }
}
