/**
 * Provider/config/system/gateway/remote/terminal/schedule RPC method
 * registrations. Split from server.ts registerServer.
 */

import { type CustomSearchTemplate, type ProviderName, redactProviderPreset, type ScheduledTask, type WebSearchConfig } from "@codepilot/core";
import { type GatewayStatsSummary } from "../gateway/stats.js";
import { ErrorCode, Peer, RpcError } from "../rpc.js";
import { listTerminalShells, type TerminalShellsResult } from "../terminalHost.js";
import { type ServerContext } from "./context.js";
import { type DeviceAuthSnapshot } from "./deviceOauth.js";
import { handleBrowserImportLoginState, handleBrowserListImportSources } from "./handlers/browserImport.js";
import {
  handleConfigDeleteProvider,
  handleConfigGet,
  handleConfigListRemoteModels,
  handleConfigResolveModelTarget,
  handleConfigSelectableModels,
  handleConfigSetActive,
  handleConfigSetBrowser,
  handleConfigSetImageGen,
  handleConfigSetOnboarded,
  handleConfigSetSandbox,
  handleConfigSetWebSearch,
  handleConfigStartupNotices,
  handleConfigUpsertProvider,
} from "./handlers/config.js";
import {
  handleChatGptAuthCancel,
  handleChatGptAuthStart,
  handleChatGptAuthStatus,
  handleChatGptAuthSubmit,
  handleCopilotAuthCancel,
  handleCopilotAuthStart,
  handleCopilotAuthStatus,
  handleDeviceAuthCancel,
  handleDeviceAuthStart,
  handleDeviceAuthStatus,
  handleProviderLogout,
} from "./handlers/copilotAuth.js";
import {
  type GatewayGetResult,
  handleGatewayGet,
  handleGatewaySet,
  handleGatewayStats,
  handleGatewayTokenCreate,
  handleGatewayTokenReveal,
  handleGatewayTokenRevoke,
} from "./handlers/gateway.js";
import { handleMemoryDelete, handleMemoryList } from "./handlers/memory.js";
import { handleRemotePairMint, handleRemotePairRedeem, handleRemoteRevokeAll } from "./handlers/remote.js";
import { handleScheduleAdd, handleScheduleList, handleScheduleRemove, handleScheduleUpdate } from "./handlers/schedule.js";
import { handleDaemonShutdown, handleSandboxProvision, handleSystemLanIps, handleSystemUpdateApply, handleSystemUpdateCheck } from "./handlers/system.js";
import { type SandboxStatusWire } from "./sandboxWire.js";
import { registerMethod } from "./typedRegister.js";
import {
  type ChatGptAuthSnapshot,
  type ConfigDeleteProviderParams,
  type ConfigGetWireResult,
  type ConfigResolveModelTargetParams,
  type ConfigResolveModelTargetResult,
  type ConfigSelectableModelsParams,
  type ConfigSelectableModelsResult,
  type ConfigSetActiveParams,
  type ConfigStartupNoticesResult,
  type ConfigUpsertProviderParams,
  type CopilotAuthCancelWireResult,
  type CopilotAuthStartParams,
  type CopilotAuthStartWireResult,
  type CopilotAuthStatusWireResult,
  type ProviderChatGptAuthSubmitParams,
  type SystemUpdateApplyResult,
  type SystemUpdateCheckResult,
} from "./wireTypes.js";

export function registerSystemMethods(peer: Peer, ctx: ServerContext): void {
  registerSystemConfigMethods(peer, ctx);
  registerSystemSearchAndBrowserMethods(peer, ctx);
  registerSystemLifecycleMethods(peer, ctx);
  registerTerminalMethods(peer, ctx);
  registerMemoryMethods(peer, ctx);
}

function registerMemoryMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<
    { cwd?: string | undefined } | undefined,
    {
      entries: Array<{
        scope: "project" | "user" | "progressive";
        name: string;
        size: number;
        updatedAt: number;
        preview: string;
      }>;
    }
  >(peer, "memory/list", (p) => handleMemoryList(ctx, p));
  registerMethod<{ cwd?: string | undefined; scope: "project" | "user" | "progressive"; name: string }, { removed: boolean }>(peer, "memory/delete", (p) =>
    handleMemoryDelete(ctx, p),
  );
}

function registerSystemConfigMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<{ cwd?: string | undefined }, ConfigGetWireResult>(peer, "config/get", (p) => handleConfigGet(ctx, p));

  registerMethod<ConfigResolveModelTargetParams, ConfigResolveModelTargetResult>(peer, "config/resolveModelTarget", (p) =>
    handleConfigResolveModelTarget(ctx, p),
  );

  registerMethod<ConfigSelectableModelsParams, ConfigSelectableModelsResult>(peer, "config/selectableModels", (p) => handleConfigSelectableModels(ctx, p));

  registerMethod<Record<string, never>, ConfigStartupNoticesResult>(peer, "config/startupNotices", () => handleConfigStartupNotices(ctx));

  registerMethod<ConfigUpsertProviderParams, { providers: Record<string, ReturnType<typeof redactProviderPreset>> }>(peer, "config/upsertProvider", (p) =>
    handleConfigUpsertProvider(ctx, p),
  );

  registerMethod<ConfigDeleteProviderParams, { providers: Record<string, ReturnType<typeof redactProviderPreset>> }>(peer, "config/deleteProvider", (p) =>
    handleConfigDeleteProvider(ctx, p),
  );

  registerMethod<ConfigSetActiveParams, { model: string; providerId: string }>(peer, "config/setActive", (p) => handleConfigSetActive(ctx, p));

  registerMethod<
    {
      baseURL?: string | undefined;
      apiKey?: string | undefined;
      model?: string | undefined;
      enabled?: boolean | undefined;
    },
    {
      imageGen: {
        baseURL?: string | undefined;
        model?: string | undefined;
        enabled: boolean;
        hasApiKey: boolean;
      };
    }
  >(peer, "config/setImageGen", (p) => handleConfigSetImageGen(ctx, p));

  registerMethod<CopilotAuthStartParams, CopilotAuthStartWireResult>(peer, "provider/copilotAuth-start", (p) => handleCopilotAuthStart(ctx, p));

  registerMethod<Record<string, never>, CopilotAuthStatusWireResult>(peer, "provider/copilotAuth-status", () => handleCopilotAuthStatus(ctx));

  registerMethod<Record<string, never>, CopilotAuthCancelWireResult>(peer, "provider/copilotAuth-cancel", () => handleCopilotAuthCancel(ctx));

  registerMethod<Record<string, never>, ChatGptAuthSnapshot>(peer, "provider/chatgptAuth-start", () => handleChatGptAuthStart(ctx));

  registerMethod<Record<string, never>, ChatGptAuthSnapshot>(peer, "provider/chatgptAuth-status", () => handleChatGptAuthStatus(ctx));

  registerMethod<ProviderChatGptAuthSubmitParams, ChatGptAuthSnapshot>(peer, "provider/chatgptAuth-submit", (p) => handleChatGptAuthSubmit(ctx, p));

  registerMethod<Record<string, never>, ChatGptAuthSnapshot>(peer, "provider/chatgptAuth-cancel", () => handleChatGptAuthCancel(ctx));

  registerMethod<{ providerId?: string | undefined }, DeviceAuthSnapshot>(peer, "provider/deviceAuth-start", (p) => handleDeviceAuthStart(ctx, p));

  registerMethod<{ providerId?: string | undefined }, DeviceAuthSnapshot>(peer, "provider/deviceAuth-status", (p) => handleDeviceAuthStatus(ctx, p));

  registerMethod<{ providerId?: string | undefined }, DeviceAuthSnapshot>(peer, "provider/deviceAuth-cancel", (p) => handleDeviceAuthCancel(ctx, p));

  registerMethod<{ providerId?: string | undefined }, { removed: boolean }>(peer, "provider/logout", (p) => handleProviderLogout(ctx, p));

  registerMethod<Record<string, never>, GatewayGetResult>(peer, "gateway/get", (p) => handleGatewayGet(ctx, p));

  registerMethod<{ gateway?: unknown | undefined }, GatewayGetResult>(peer, "gateway/set", (p) => handleGatewaySet(ctx, p));

  registerMethod<{ label?: string | undefined; expiresInDays?: number | undefined }, { token: string; id: string; hint: string; gateway: GatewayGetResult }>(
    peer,
    "gateway/tokenCreate",
    (p) => handleGatewayTokenCreate(ctx, p),
  );

  registerMethod<{ id: string }, { id: string; token: string; hint?: string | undefined }>(peer, "gateway/tokenReveal", (p) =>
    handleGatewayTokenReveal(ctx, p),
  );

  registerMethod<{ id: string }, GatewayGetResult>(peer, "gateway/tokenRevoke", (p) => handleGatewayTokenRevoke(ctx, p));

  registerMethod<
    {
      days?: number | undefined;
      now?: number | undefined;
      tzOffsetMinutes?: number | undefined;
    },
    GatewayStatsSummary & { days: number }
  >(peer, "gateway/stats", (p) => handleGatewayStats(ctx, p));
}

function registerSystemSearchAndBrowserMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<
    {
      provider?: WebSearchConfig["provider"] | null | undefined;
      apiKey?: string | undefined;
      cx?: string | undefined;
      engineId?: string | null | undefined;
      env?: Record<string, string> | null | undefined;
      custom?: CustomSearchTemplate | null | undefined;
    },
    {
      webSearch: {
        provider?: string | undefined;
        hasApiKey: boolean;
        customUrl?: string | undefined;
        engineId?: string | undefined;
        custom?: CustomSearchTemplate | undefined;
        env?: Record<string, string> | undefined;
      };
    }
  >(peer, "config/setWebSearch", (p) => handleConfigSetWebSearch(ctx, p));

  registerMethod<{ onboardedAt?: string | undefined }, { onboardedAt: string }>(peer, "config/setOnboarded", (p) => handleConfigSetOnboarded(ctx, p));

  registerMethod<
    {
      mode?: "off" | "workspace-write" | "read-only" | undefined;
      sessionId?: string | undefined;
    },
    { sandbox: SandboxStatusWire }
  >(peer, "config/setSandbox", (p) => handleConfigSetSandbox(ctx, p));

  registerMethod<
    {
      enabled?: boolean | undefined;
      backend?: "auto" | "playwright" | "desktop" | undefined;
      headless?: boolean | undefined;
      profile?: "isolated" | "persistent" | undefined;
      allowLocal?: boolean | undefined;
      tunnel?: boolean | undefined;
      openLinksIn?: "system" | "browser" | undefined;
      extensions?: string[] | undefined;
    },
    {
      browser: {
        enabled: boolean;
        backend: string;
        headless: boolean;
        profile: string;
        allowLocal: boolean;
        tunnel: boolean;
        openLinksIn: string;
        extensions: string[];
      };
    }
  >(peer, "config/setBrowser", (p) => handleConfigSetBrowser(ctx, p));

  registerMethod<Record<string, never> | undefined, { sources: Array<{ id: string; name: string }> }>(peer, "browser/listImportSources", () =>
    handleBrowserListImportSources(ctx),
  );

  registerMethod<{ sourceId: string }, { imported: number; source: string }>(peer, "browser/importLoginState", (p) => handleBrowserImportLoginState(ctx, p));

  registerMethod<
    {
      providerId?: string | undefined;
      provider?: ProviderName | undefined;
      baseURL?: string | undefined;
      apiKey?: string | undefined;
      headers?: Record<string, string> | undefined;
    },
    {
      models: Array<{
        id: string;
        contextWindowMax?: number | undefined;
        modalities?: Array<"text" | "image" | "audio" | "video"> | undefined;
        maxOutputTokens?: number | undefined;
      }>;
    }
  >(peer, "config/listRemoteModels", (p) => handleConfigListRemoteModels(ctx, p));
}

function registerSystemLifecycleMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<Record<string, never>, SystemUpdateCheckResult>(peer, "system/update-check", () => handleSystemUpdateCheck());

  registerMethod<Record<string, never>, SystemUpdateApplyResult>(peer, "system/update-apply", () => handleSystemUpdateApply());

  registerMethod<
    {
      serveUrl: string;
      cwd?: string | undefined;
      cwds?: string[] | undefined;
      sessionId?: string | undefined;
    },
    {
      code: string;
      url: string;
      qrPayload: string;
      expiresAt: number;
      qrDataUrl: string;
      rewritten?: boolean | undefined;
      warning?: string | undefined;
      lanIp?: string | undefined;
    }
  >(peer, "remote/pair-mint", (p) => handleRemotePairMint(ctx, p));

  registerMethod<Record<string, never>, { lanIps: string[]; bindHostHint: string }>(peer, "system/lan-ips", () => handleSystemLanIps());
  registerMethod<Record<string, never> | undefined, { ok: boolean; message: string }>(peer, "sandbox/provision", () => handleSandboxProvision(ctx));
  registerMethod<Record<string, never> | undefined, { ok: boolean }>(peer, "daemon/shutdown", () => handleDaemonShutdown(ctx));

  registerMethod<
    { code: string; secret: string },
    {
      token: string;
      cwd: string;
      sessionId?: string | undefined;
      caps: string[];
    }
  >(peer, "remote/pair-redeem", (p) => handleRemotePairRedeem(p));

  registerMethod<Record<string, never>, { revoked: boolean }>(peer, "remote/revoke-all", () => handleRemoteRevokeAll());

  registerMethod<Record<string, never>, { tasks: ScheduledTask[] }>(peer, "schedule/list", () => handleScheduleList());

  registerMethod<
    {
      title: string;
      prompt: string;
      cwd?: string | undefined;
      kind: "idle" | "once" | "daily" | "weekly" | "interval" | "cron";
      at?: string | undefined;
      daysOfWeek?: number[] | undefined;
      cron?: string | undefined;
      timezone?: string | undefined;
      runAt?: number | undefined;
      everyMinutes?: number | undefined;
      idleAfterMs?: number | undefined;
      delivery?: "new_session" | { sessionId: string } | undefined;
      paused?: boolean | undefined;
      endsAt?: number | undefined;
      model?: string | undefined;
      providerId?: string | undefined;
      agentMode?: "chat" | "plan" | "agent" | undefined;
    },
    { task: ScheduledTask }
  >(peer, "schedule/add", (p) => handleScheduleAdd(ctx, p));

  registerMethod<
    {
      id: string;
      title?: string | undefined;
      prompt?: string | undefined;
      cwd?: string | undefined;
      at?: string | undefined;
      daysOfWeek?: number[] | undefined;
      cron?: string | undefined;
      timezone?: string | undefined;
      runAt?: number | undefined;
      everyMinutes?: number | undefined;
      idleAfterMs?: number | undefined;
      delivery?: "new_session" | { sessionId: string } | undefined;
      paused?: boolean | undefined;
      endsAt?: number | undefined;
      model?: string | undefined;
      providerId?: string | undefined;
      agentMode?: "chat" | "plan" | "agent" | undefined;
      enabled?: boolean | undefined;
    },
    { task: ScheduledTask }
  >(peer, "schedule/update", (p) => handleScheduleUpdate(p));

  registerMethod<{ id: string }, { removed: boolean }>(peer, "schedule/remove", (p) => handleScheduleRemove(p));

  registerMethod<Record<string, never>, TerminalShellsResult>(peer, "terminal/list-shells", () => listTerminalShells());
}

function registerTerminalMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<
    {
      shell?: string | undefined;
      cwd?: string | undefined;
      cols?: number | undefined;
      rows?: number | undefined;
    },
    { terminalId: string; shell: string }
  >(peer, "terminal/open", async (p) => {
    if (ctx.remoteGrant) {
      throw new RpcError(ErrorCode.InvalidRequest, "Interactive terminal is not available over remote control");
    }
    const box: { id: string } = { id: "" };
    const handle = await ctx.terminals.open({
      shell: p?.shell,
      cwd: p?.cwd?.trim() || ctx.defaultCwd,
      cols: p?.cols,
      rows: p?.rows,
      onData: (data) => {
        const terminalId = box.id;
        if (!terminalId) return;
        void ctx.peer
          .notify<{ terminalId: string; data: string }>("terminal/data", {
            terminalId,
            data,
          })
          .catch(() => {});
      },
      onExit: (exitCode) => {
        const terminalId = box.id;
        if (!terminalId) return;
        void ctx.peer
          .notify<{ terminalId: string; exitCode: number }>("terminal/exit", {
            terminalId,
            exitCode,
          })
          .catch(() => {});
      },
    });
    box.id = handle.id;
    return { terminalId: handle.id, shell: handle.shell };
  });

  registerMethod<{ terminalId: string; data: string }, Record<string, never>>(peer, "terminal/write", (p) => {
    if (!p?.terminalId?.trim()) throw new RpcError(ErrorCode.InvalidParams, "terminalId required");
    ctx.terminals.write(p.terminalId, p.data ?? "");
    return {};
  });

  registerMethod<{ terminalId: string; cols: number; rows: number }, Record<string, never>>(peer, "terminal/resize", (p) => {
    if (!p?.terminalId?.trim()) throw new RpcError(ErrorCode.InvalidParams, "terminalId required");
    ctx.terminals.resize(p.terminalId, p.cols ?? 80, p.rows ?? 24);
    return {};
  });

  registerMethod<{ terminalId: string }, Record<string, never>>(peer, "terminal/close", (p) => {
    if (!p?.terminalId?.trim()) throw new RpcError(ErrorCode.InvalidParams, "terminalId required");
    ctx.terminals.close(p.terminalId);
    return {};
  });
}
