// TUI engine capabilities go through the protocol server. The in-process
// engine and the shared daemon both speak the same RPC surface.

import type { ScheduledTask, SlashCommand } from "@codepilot/core";
import type { WireClient } from "@codepilot/protocol/wire-client";

export interface TuiEngineRpc {
  describeHooks(sessionId: string): Promise<string>;
  describeAgents(cwd: string, sessionId?: string): Promise<string>;
  describeSkills(cwd: string, sessionId?: string): Promise<string>;
  commandGrants(cwd: string, sessionId?: string): Promise<Array<{ name: string; allowedTools: string[] }>>;
  listPromptCommands(cwd: string): Promise<{ commands: SlashCommand[]; warnings: string[] }>;
  expandCommand(
    cwd: string,
    name: string,
    args?: string,
  ): Promise<{
    prompt: string;
    model?: string;
    allowedTools?: string[];
  }>;
  exportSession(sessionId: string, format: "markdown" | "jsonl" | "invocations" | "html"): Promise<string>;
  shareSession(sessionId: string): Promise<{ ok: true; gistUrl: string } | { ok: false; reason: string; detail: string }>;
  runGoal(sessionId: string, objective: string, maxRounds?: number): Promise<{ accepted: true; running: boolean }>;
  initProject(force?: boolean): Promise<{ path: string; created: boolean; skipped: boolean }>;
  mintRemotePairing(params: { serveUrl: string; cwd?: string; sessionId?: string }): Promise<{ qrPayload: string; code: string }>;
  startMcpOauth(name: string): Promise<{ state: string; url?: string; error?: string }>;
  mcpOauthStatus(name: string): Promise<{ state: string; url?: string; error?: string }>;
  listPlugins(): Promise<
    Array<{
      name: string;
      description: string;
      version: string;
      source: string;
      userConfig?: Record<
        string,
        {
          type: "string" | "number" | "boolean";
          title?: string;
          description?: string;
          default?: string | number | boolean;
          options?: string[];
        }
      >;
      userConfigValues?: Record<string, string | number | boolean>;
    }>
  >;
  listScheduledTasks(): Promise<ScheduledTask[]>;
  gcProjectArtifacts(sessionId: string, dryRun?: boolean): Promise<{ removed: number; bytesReclaimed: number; scanned: number; referenced: number }>;
  resolveMcpToolExposure(
    serverExposure: "direct" | "codemode" | "deferred" | "hidden" | undefined,
    toolExposure: Record<string, "direct" | "codemode" | "deferred" | "hidden"> | undefined,
    tool: string,
  ): Promise<"direct" | "codemode" | "deferred" | "hidden">;
}

let current: TuiEngineRpc | undefined;

export function setTuiEngineRpc(rpc: TuiEngineRpc | undefined): void {
  current = rpc;
}

export function tuiEngineRpc(): TuiEngineRpc {
  if (!current) throw new Error("engine RPC is not connected");
  return current;
}

export function engineRpcFromWire(wire: WireClient, _cwd: string): TuiEngineRpc {
  return {
    async describeHooks(sessionId) {
      return (await wire.sessionIntrospectionDescribeHooks({ sessionId })).text;
    },
    async describeAgents(projectCwd, sessionId) {
      return (
        await wire.sessionIntrospectionDescribeAgents({
          cwd: projectCwd,
          ...(sessionId ? { sessionId } : {}),
        })
      ).text;
    },
    async describeSkills(projectCwd, sessionId) {
      return (
        await wire.sessionIntrospectionDescribeSkills({
          cwd: projectCwd,
          ...(sessionId ? { sessionId } : {}),
        })
      ).text;
    },
    async commandGrants(projectCwd, sessionId) {
      return (
        await wire.sessionIntrospectionCommandGrants({
          cwd: projectCwd,
          ...(sessionId ? { sessionId } : {}),
        })
      ).grants;
    },
    async listPromptCommands(projectCwd) {
      const listed = await wire.commandsList({ cwd: projectCwd });
      const commands: SlashCommand[] = listed.commands
        .filter((c) => c.kind === "prompt" && c.source !== "builtin")
        .map((c) => ({
          name: c.name,
          description: c.description,
          argumentHint: c.argumentHint,
          source: c.source === "mcp" || c.source === "plugin" || c.source === "user" || c.source === "project" ? c.source : "project",
          path: "",
          body: "",
        }));
      return { commands, warnings: listed.warnings };
    },
    async expandCommand(projectCwd, name, args) {
      const expanded = await wire.commandsExpand({
        cwd: projectCwd,
        name,
        ...(args ? { args } : {}),
      });
      return {
        prompt: expanded.prompt,
        ...(expanded.model ? { model: expanded.model } : {}),
        ...(expanded.allowedTools ? { allowedTools: expanded.allowedTools } : {}),
      };
    },
    async exportSession(sessionId, format) {
      return (await wire.sessionExport({ sessionId, format })).body;
    },
    async shareSession(sessionId) {
      const share = await wire.sessionShare({ sessionId });
      if (share.ok) return { ok: true, gistUrl: share.gistUrl };
      return { ok: false, reason: share.reason, detail: share.detail };
    },
    async runGoal(sessionId, objective, maxRounds) {
      return await wire.sessionGoal({
        sessionId,
        objective,
        ...(typeof maxRounds === "number" ? { maxRounds } : {}),
      });
    },
    async initProject(force) {
      return await wire.workspaceInit({ ...(force ? { force: true } : {}) });
    },
    async mintRemotePairing(params) {
      const minted = await wire.remotePairMint(params);
      return { qrPayload: minted.qrPayload, code: minted.code };
    },
    async startMcpOauth(name) {
      return await wire.mcpOauthStart({ name });
    },
    async mcpOauthStatus(name) {
      return await wire.mcpOauthStatus({ name });
    },
    async listPlugins() {
      return (await wire.pluginsList({})).plugins;
    },
    async listScheduledTasks() {
      return (await wire.scheduleList({})).tasks;
    },
    async gcProjectArtifacts(sessionId, dryRun) {
      return await wire.sessionGcArtifacts({
        sessionId,
        ...(dryRun !== undefined ? { dryRun } : {}),
      });
    },
    async resolveMcpToolExposure(serverExposure, toolExposure, tool) {
      const res = await wire.mcpResolveToolExposure({
        ...(serverExposure !== undefined ? { serverExposure } : {}),
        ...(toolExposure !== undefined ? { toolExposure } : {}),
        tool,
      });
      return res.exposure;
    },
  };
}
