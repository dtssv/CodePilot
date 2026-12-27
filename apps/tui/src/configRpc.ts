// TUI config writes and capability reads go through the protocol server. The
// in-process engine and the shared daemon both speak the same RPC surface, so
// onboarding, provider setup, sign-in, and status notices never touch the user
// config file or engine internals from this process.

import type { ProviderPreset, ProviderTemplate, RemoteModelInfo, SearchEngineTemplate, SelectableModel, WebSearchProvider } from "@codepilot/core";
import type { WireClient } from "@codepilot/protocol/wire-client";
import type { ConfigGetWireResult } from "@codepilot/protocol/wire-types";

export interface TuiAuthSnapshot {
  state: string;
  userCode?: string | undefined;
  verificationUri?: string | undefined;
  expiresIn?: number | undefined;
  error?: string | undefined;
}

export interface TuiChatGptAuthSnapshot {
  state: string;
  url?: string | undefined;
  error?: string | undefined;
}

export interface TuiDeviceAuthSnapshot extends TuiAuthSnapshot {
  providerId: string;
}

export interface TuiConfigRpc {
  config(): Promise<ConfigGetWireResult>;
  selectableModels(): Promise<SelectableModel[]>;
  resolveModelTarget(model: string): Promise<{ model: string; providerId?: string | undefined }>;
  listRemoteModels(params: {
    providerId?: string | undefined;
    provider?: string | undefined;
    baseURL?: string | undefined;
    apiKey?: string | undefined;
    headers?: Record<string, string> | undefined;
  }): Promise<RemoteModelInfo[]>;
  searchEngines(): Promise<SearchEngineTemplate[]>;
  templates(): Promise<ProviderTemplate[]>;
  setOnboarded(onboardedAt?: string): Promise<void>;
  setWebSearch(params: {
    provider?: WebSearchProvider | null | undefined;
    apiKey?: string | undefined;
    engineId?: string | null | undefined;
    custom?: unknown;
    env?: Record<string, string> | null | undefined;
  }): Promise<void>;
  setImageGen(params: { baseURL?: string; apiKey?: string; model?: string; enabled?: boolean }): Promise<void>;
  upsertProvider(id: string, preset: ProviderPreset, opts?: { setActive?: boolean; sessionId?: string }): Promise<void>;
  setActive(providerId: string, opts?: { model?: string; sessionId?: string }): Promise<void>;
  setPluginUserConfig(plugin: string, key: string, value: string | number | boolean | null): Promise<void>;
  pluginUserConfig(): Promise<Record<string, Record<string, string | number | boolean>>>;
  takeStartupNotices(): Promise<{ network?: string | undefined; secretStorage?: string | undefined }>;
  copilotAuthStart(providerId?: string): Promise<TuiAuthSnapshot>;
  copilotAuthStatus(): Promise<TuiAuthSnapshot>;
  copilotAuthCancel(): Promise<TuiAuthSnapshot>;
  deviceAuthStart(providerId: string): Promise<TuiDeviceAuthSnapshot>;
  deviceAuthStatus(providerId: string): Promise<TuiDeviceAuthSnapshot>;
  deviceAuthCancel(providerId: string): Promise<TuiDeviceAuthSnapshot>;
  chatgptAuthStart(): Promise<TuiChatGptAuthSnapshot>;
  chatgptAuthStatus(): Promise<TuiChatGptAuthSnapshot>;
  chatgptAuthSubmit(input: string): Promise<TuiChatGptAuthSnapshot>;
  chatgptAuthCancel(): Promise<TuiChatGptAuthSnapshot>;
  providerLogout(providerId: string): Promise<{ removed: boolean }>;
}

let current: TuiConfigRpc | undefined;

export function setTuiConfigRpc(rpc: TuiConfigRpc | undefined): void {
  current = rpc;
}

export function tuiConfigRpc(): TuiConfigRpc {
  if (!current) throw new Error("config RPC is not connected");
  return current;
}

export function configRpcFromWire(wire: WireClient, cwd: string): TuiConfigRpc {
  return {
    async config() {
      return await wire.configGet({ cwd });
    },
    async selectableModels() {
      return (await wire.configSelectableModels({ cwd })).models;
    },
    async resolveModelTarget(model) {
      return await wire.configResolveModelTarget({ cwd, model });
    },
    async listRemoteModels(params) {
      const { models } = await wire.configListRemoteModels({
        ...(params.providerId !== undefined ? { providerId: params.providerId } : {}),
        ...(params.provider !== undefined ? { provider: params.provider as never } : {}),
        ...(params.baseURL !== undefined ? { baseURL: params.baseURL } : {}),
        ...(params.apiKey !== undefined ? { apiKey: params.apiKey } : {}),
        ...(params.headers !== undefined ? { headers: params.headers } : {}),
      });
      return models;
    },
    async searchEngines() {
      return (await wire.configGet({ cwd })).webSearch.engines;
    },
    async templates() {
      return (await wire.configGet({ cwd })).templates;
    },
    async setOnboarded(onboardedAt) {
      await wire.configSetOnboarded(onboardedAt ? { onboardedAt } : {});
    },
    async setWebSearch(params) {
      await wire.configSetWebSearch(params as never);
    },
    async setImageGen(params) {
      await wire.configSetImageGen(params);
    },
    async upsertProvider(id, preset, opts) {
      await wire.configUpsertProvider({
        id,
        preset: preset as never,
        ...(opts?.setActive !== undefined ? { setActive: opts.setActive } : {}),
        ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      });
    },
    async setActive(providerId, opts) {
      await wire.configSetActive({
        providerId,
        ...(opts?.model ? { model: opts.model } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
      });
    },
    async setPluginUserConfig(plugin, key, value) {
      await wire.pluginsSetUserConfig({ plugin, key, value, cwd });
    },
    async pluginUserConfig() {
      const listed = await wire.pluginsList({});
      const stored: Record<string, Record<string, string | number | boolean>> = {};
      for (const plugin of listed.plugins) {
        if (plugin.userConfigValues) stored[plugin.name] = plugin.userConfigValues;
      }
      return stored;
    },
    async takeStartupNotices() {
      return await wire.configStartupNotices({});
    },
    async copilotAuthStart(providerId) {
      return await wire.providerCopilotAuthStart(providerId !== undefined ? { providerId } : {});
    },
    async copilotAuthStatus() {
      return await wire.providerCopilotAuthStatus({});
    },
    async copilotAuthCancel() {
      return await wire.providerCopilotAuthCancel({});
    },
    async deviceAuthStart(providerId) {
      return await wire.providerDeviceAuthStart({ providerId });
    },
    async deviceAuthStatus(providerId) {
      return await wire.providerDeviceAuthStatus({ providerId });
    },
    async deviceAuthCancel(providerId) {
      return await wire.providerDeviceAuthCancel({ providerId });
    },
    async chatgptAuthStart() {
      return await wire.providerChatgptAuthStart({});
    },
    async chatgptAuthStatus() {
      return await wire.providerChatgptAuthStatus({});
    },
    async chatgptAuthSubmit(input) {
      return await wire.providerChatgptAuthSubmit({ input });
    },
    async chatgptAuthCancel() {
      return await wire.providerChatgptAuthCancel({});
    },
    async providerLogout(providerId) {
      return await wire.providerLogout({ providerId });
    },
  };
}
