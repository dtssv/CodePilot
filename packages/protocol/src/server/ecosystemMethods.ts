/**
 * MCP/plugins/connectors/skills RPC method registrations. Split from
 * server.ts registerServer.
 */

import {
  type CatalogListTab,
  type ConnectorListPage,
  type InspectMcpServerResult,
  type InstalledMcpServer,
  type InstallMcpJsonResult,
  type InstallSkillArchiveResult,
  type MarketplaceEntry,
  type McpMarketLink,
  type PluginCapabilityReport,
  type ProjectMcpServer,
  type SaveSkillResult,
  type SkillContent,
  type SkillFileContent,
  type SkillListPage,
  type SkillListTab,
} from "@codepilot/core";
import { Peer } from "../rpc.js";
import { type ServerContext } from "./context.js";
import {
  handleConnectorsInstall,
  handleConnectorsList,
  handleConnectorsSetEnabled,
  handleConnectorsUpdate,
  handleSkillsCreatorPrompt,
  handleSkillsGet,
  handleSkillsGetFile,
  handleSkillsInstall,
  handleSkillsInstallArchive,
  handleSkillsInstallSource,
  handleSkillsList,
  handleSkillsSave,
  handleSkillsSaveFile,
  handleSkillsSetEnabled,
} from "./handlers/connectors.js";
import {
  handleMcpApproveProject,
  handleMcpExposureLive,
  handleMcpInspect,
  handleMcpInstallJson,
  handleMcpList,
  handleMcpListProject,
  handleMcpMarkets,
  handleMcpOauthCancel,
  handleMcpOauthStart,
  handleMcpOauthStatus,
  handleMcpReconnect,
  handleMcpResolveToolExposure,
  handleMcpRuntime,
  handleMcpSetEnabled,
  handleMcpSignoutLive,
  handleMcpToggleLive,
  handleMcpToolExposureLive,
} from "./handlers/mcp.js";
import {
  handlePluginSetUserConfig,
  handlePluginsInspect,
  handlePluginsInstall,
  handlePluginsList,
  handlePluginsMarket,
  handlePluginsTrust,
  handlePluginsUninstall,
} from "./handlers/plugins.js";
import { type McpOauthState } from "./mcpOpenAuth.js";
import { registerMethod } from "./typedRegister.js";
import { type McpRuntimeWireResult } from "./wireTypes.js";

export function registerEcosystemMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<Record<string, never>, { markets: McpMarketLink[] }>(peer, "mcp/markets", () => handleMcpMarkets());

  registerMethod<{ json: string; name?: string | undefined }, InstallMcpJsonResult>(peer, "mcp/install-json", (p) => handleMcpInstallJson(p));

  registerMethod<Record<string, never>, { servers: InstalledMcpServer[] }>(peer, "mcp/list", () => handleMcpList());

  registerMethod<{ name: string; enabled: boolean }, { name: string; enabled: boolean; message: string }>(peer, "mcp/set-enabled", (p) =>
    handleMcpSetEnabled(p),
  );

  registerMethod<{ name: string }, InspectMcpServerResult>(peer, "mcp/inspect", (p) => handleMcpInspect(ctx, p));

  registerMethod<{ cwd?: string | undefined }, { servers: ProjectMcpServer[] }>(peer, "mcp/list-project", (p) => handleMcpListProject(ctx, p));

  registerMethod<{ name: string; cwd?: string | undefined }, { name: string; message: string }>(peer, "mcp/approve-project", (p) =>
    handleMcpApproveProject(ctx, p),
  );

  registerMethod<
    { name: string },
    {
      state: McpOauthState;
      url?: string | undefined;
      error?: string | undefined;
    }
  >(peer, "mcp/oauth-start", (p) => handleMcpOauthStart(ctx, p));

  registerMethod<
    { name: string },
    {
      state: McpOauthState;
      url?: string | undefined;
      error?: string | undefined;
    }
  >(peer, "mcp/oauth-status", (p) => handleMcpOauthStatus(p));

  registerMethod<{ name: string }, { state: McpOauthState }>(peer, "mcp/oauth-cancel", (p) => handleMcpOauthCancel(p));

  registerMethod<{ sessionId: string }, McpRuntimeWireResult>(peer, "mcp/runtime", (p) => handleMcpRuntime(ctx, p));

  registerMethod<
    {
      serverExposure?: "direct" | "codemode" | "deferred" | "hidden" | undefined;
      toolExposure?: Record<string, "direct" | "codemode" | "deferred" | "hidden"> | undefined;
      tool: string;
    },
    { exposure: "direct" | "codemode" | "deferred" | "hidden" }
  >(peer, "mcp/resolveToolExposure", (p) => handleMcpResolveToolExposure(p));

  registerMethod<
    {
      sessionId: string;
      name?: string | undefined;
      exposure?: string | undefined;
    },
    { ok: true }
  >(peer, "mcp/exposure-live", (p) => handleMcpExposureLive(ctx, p));

  registerMethod<
    {
      sessionId: string;
      name?: string | undefined;
      tool?: string | undefined;
      exposure?: string | undefined;
    },
    { ok: true }
  >(peer, "mcp/tool-exposure-live", (p) => handleMcpToolExposureLive(ctx, p));

  registerMethod<{ sessionId: string; name?: string | undefined }, { removed: boolean }>(peer, "mcp/signout-live", (p) => handleMcpSignoutLive(ctx, p));

  registerMethod<{ sessionId: string; name?: string | undefined }, { ok: true }>(peer, "mcp/reconnect", (p) => handleMcpReconnect(ctx, p));

  registerMethod<{ sessionId: string; name?: string | undefined; enabled: boolean }, { ok: true }>(peer, "mcp/toggle-live", (p) => handleMcpToggleLive(ctx, p));

  registerMethod<{ query?: string | undefined }, { plugins: MarketplaceEntry[]; describe: Record<string, string> }>(peer, "plugins/market", (p) =>
    handlePluginsMarket(p),
  );

  registerMethod<
    Record<string, never>,
    {
      plugins: {
        name: string;
        description: string;
        version: string;
        source: string;
        enabled: boolean;
        trusted: boolean;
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
        userConfigValues?: Record<string, string | number | boolean> | undefined;
      }[];
    }
  >(peer, "plugins/list", () => handlePluginsList(ctx));

  registerMethod<
    {
      plugin: string;
      key: string;
      value: string | number | boolean | null;
      cwd?: string | undefined;
    },
    { ok: true }
  >(peer, "plugins/setUserConfig", (p) => handlePluginSetUserConfig(p));

  registerMethod<{ source: string }, PluginCapabilityReport>(peer, "plugins/inspect", (p) => handlePluginsInspect(p));

  registerMethod<{ source: string; force?: boolean | undefined; expectedHash: string }, { name: string; path: string }>(peer, "plugins/install", (p) =>
    handlePluginsInstall(p),
  );

  registerMethod<{ name: string }, { removed: boolean }>(peer, "plugins/uninstall", (p) => handlePluginsUninstall(ctx, p));

  registerMethod<{ name: string }, { trusted: boolean }>(peer, "plugins/trust", (p) => handlePluginsTrust(ctx, p));

  registerMethod<
    {
      q?: string | undefined;
      tab?: CatalogListTab | undefined;
      offset?: number | undefined;
      limit?: number | undefined;
    },
    ConnectorListPage
  >(peer, "connectors/list", (p) => handleConnectorsList(p));

  registerMethod<
    { connectorId: string; values: Record<string, string> },
    {
      mcpName?: string | undefined;
      skillPath?: string | undefined;
      mcpConfigPath: string;
      message: string;
    }
  >(peer, "connectors/install", (p) => handleConnectorsInstall(p));

  registerMethod<
    { connectorId: string; values: Record<string, string> },
    {
      mcpName?: string | undefined;
      skillPath?: string | undefined;
      mcpConfigPath: string;
      message: string;
    }
  >(peer, "connectors/update", (p) => handleConnectorsUpdate(p));

  registerMethod<{ connectorId: string; enabled: boolean }, { connectorId: string; enabled: boolean; message: string }>(peer, "connectors/set-enabled", (p) =>
    handleConnectorsSetEnabled(p),
  );

  registerMethod<
    {
      q?: string | undefined;
      tab?: SkillListTab | undefined;
      offset?: number | undefined;
      limit?: number | undefined;
    },
    SkillListPage
  >(peer, "skills/list", (p) => handleSkillsList(ctx, p));

  registerMethod<{ connectorId: string }, { skillPath: string; message: string }>(peer, "skills/install", (p) => handleSkillsInstall(p));

  registerMethod<{ filename: string; dataBase64: string }, InstallSkillArchiveResult>(peer, "skills/install-archive", (p) => handleSkillsInstallArchive(p));

  registerMethod<{ source: string }, InstallSkillArchiveResult>(peer, "skills/install-source", (p) => handleSkillsInstallSource(p));

  registerMethod<{ name: string; enabled: boolean }, { name: string; enabled: boolean; message: string }>(peer, "skills/set-enabled", (p) =>
    handleSkillsSetEnabled(p),
  );

  registerMethod<{ name: string }, SkillContent>(peer, "skills/get", (p) => handleSkillsGet(ctx, p));

  registerMethod<{ name: string; relativePath: string }, SkillFileContent>(peer, "skills/get-file", (p) => handleSkillsGetFile(ctx, p));

  registerMethod<{ name: string; markdown: string }, SaveSkillResult>(peer, "skills/save", (p) => handleSkillsSave(ctx, p));

  registerMethod<{ name: string; relativePath: string; content: string }, SaveSkillResult>(peer, "skills/save-file", (p) => handleSkillsSaveFile(ctx, p));

  registerMethod<Record<string, never>, { prompt: string }>(peer, "skills/creator-prompt", () => handleSkillsCreatorPrompt());
}
