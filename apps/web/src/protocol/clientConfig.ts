import type { ProviderName } from "@codepilot/core";
import type {
  ClientRpcHost,
  ConfigProviderPreset,
  ConfigProviderRedacted,
  ConfigSnapshot,
  CopilotAuthSnapshot,
  CustomSearchTemplateInfo,
  RemoteModelInfo,
  SandboxStatusInfo,
} from "./clientTypes.js";

export async function getConfig(host: ClientRpcHost, cwd?: string): Promise<ConfigSnapshot> {
  return host.wire.configGet({ cwd });
}

export async function setImageGen(
  host: ClientRpcHost,
  patch: {
    baseURL?: string;
    apiKey?: string;
    model?: string;
    enabled?: boolean;
  },
): Promise<{
  imageGen: {
    baseURL?: string;
    model?: string;
    enabled: boolean;
    hasApiKey: boolean;
  };
}> {
  return host.wire.configSetImageGen(patch);
}

/**
 * Set the web_search backend. Persists to the shared user config, so every
 * client following the same daemon inherits it. An empty apiKey keeps the
 * stored one; `custom` carries a full HTTP template.
 */
/** Browser automation settings — see the server handler; takes effect for
 * sessions started after the write. */
export async function setBrowser(
  host: ClientRpcHost,
  patch: {
    enabled?: boolean;
    backend?: "auto" | "playwright" | "desktop";
    headless?: boolean;
    profile?: "isolated" | "persistent";
    allowLocal?: boolean;
    tunnel?: boolean;
    openLinksIn?: "system" | "browser";
    extensions?: string[];
  },
): Promise<{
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
}> {
  return host.wire.configSetBrowser(patch);
}

/** Detected browser profiles sign-in state can be imported from. */
export async function listBrowserImportSources(host: ClientRpcHost): Promise<{ sources: Array<{ id: string; name: string }> }> {
  return host.wire.browserListImportSources({});
}

/** Import cookies from one source into the encrypted jar; future browser
 * sessions are seeded from it. */
export async function importBrowserLoginState(host: ClientRpcHost, sourceId: string): Promise<{ imported: number; source: string }> {
  return host.wire.browserImportLoginState({ sourceId });
}

export async function setWebSearch(
  host: ClientRpcHost,
  patch: {
    provider?: "duckduckgo" | "exa" | "tavily" | "parallel" | "firecrawl" | "brave" | "serper" | "google" | "custom" | null;
    apiKey?: string;
    cx?: string;
    engineId?: string | null;
    env?: Record<string, string> | null;
    custom?: CustomSearchTemplateInfo | null;
  },
): Promise<{
  webSearch: {
    provider?: string;
    hasApiKey: boolean;
    customUrl?: string;
    engineId?: string;
    custom?: CustomSearchTemplateInfo;
    env?: Record<string, string>;
  };
}> {
  return host.wire.configSetWebSearch(patch);
}

/** Stamp the first-run marker in the shared config (idempotent). */
export async function setOnboarded(host: ClientRpcHost): Promise<{ onboardedAt: string }> {
  return host.wire.configSetOnboarded({});
}

/**
 * Change the OS sandbox mode. Persists to the user config (next session
 * inherits it); pass `sessionId` to also hot-apply it to that live session so
 * the switch takes effect from the next bash command.
 */
export async function setSandbox(
  host: ClientRpcHost,
  patch: {
    mode: "off" | "workspace-write" | "read-only";
    sessionId?: string;
  },
): Promise<{
  sandbox: SandboxStatusInfo;
}> {
  return host.wire.configSetSandbox(patch);
}

export async function upsertProvider(
  host: ClientRpcHost,
  id: string,
  preset: ConfigProviderPreset,
  opts?: { setActive?: boolean; sessionId?: string },
): Promise<{ providers: Record<string, ConfigProviderRedacted> }> {
  return host.wire.configUpsertProvider({
    id,
    preset,
    setActive: opts?.setActive,
    sessionId: opts?.sessionId,
  });
}

export async function deleteProvider(host: ClientRpcHost, id: string): Promise<{ providers: Record<string, ConfigProviderRedacted> }> {
  return host.wire.configDeleteProvider({ id });
}

export async function setActiveProvider(
  host: ClientRpcHost,
  providerId: string,
  opts?: { model?: string; sessionId?: string; persist?: boolean },
): Promise<{ model: string; providerId: string }> {
  return host.wire.configSetActive({
    providerId,
    model: opts?.model,
    sessionId: opts?.sessionId,
    persist: opts?.persist,
  });
}

export async function listRemoteModels(
  host: ClientRpcHost,
  opts: {
    providerId?: string;
    provider?: ProviderName;
    baseURL?: string;
    apiKey?: string;
    headers?: Record<string, string>;
  },
): Promise<RemoteModelInfo[]> {
  const { models } = await host.wire.configListRemoteModels(opts);
  return models;
}
/**
 * Begin the GitHub Copilot device flow. Returns the user code to display; the
 * daemon keeps polling GitHub in the background, so follow up with
 * {@link copilotAuthStatus} until it leaves the `pending` state.
 */
export async function startCopilotAuth(host: ClientRpcHost, opts?: { providerId?: string; clientId?: string }): Promise<CopilotAuthSnapshot> {
  return host.wire.providerCopilotAuthStart(opts ?? {});
}

/** Poll the in-flight device flow (token is persisted by the daemon on success). */
export async function copilotAuthStatus(host: ClientRpcHost): Promise<CopilotAuthSnapshot> {
  return host.wire.providerCopilotAuthStatus({});
}

/** Abort a pending device flow — safe to call when nothing is running. */
export async function cancelCopilotAuth(host: ClientRpcHost): Promise<CopilotAuthSnapshot> {
  return host.wire.providerCopilotAuthCancel({});
}
