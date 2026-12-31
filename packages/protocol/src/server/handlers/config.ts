import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CustomSearchTemplate, ImageGenConfig, WebSearchConfig } from "@codepilot/core";
import {
  collectPluginProviderTemplates,
  deleteUserProvider,
  findProviderIdForFlat,
  listProviderTemplates,
  listRemoteModels,
  listSearchEngines,
  listSelectableModels,
  loadConfigWithSources,
  type ProviderName,
  type ProviderPreset,
  persistDiscoveredLocalRuntimes,
  type ResolvedCodepilotConfig,
  readUserConfigFile,
  redactProviderPreset,
  resolveModelTarget,
  setUserActiveEndpoint,
  takeNetworkDefaultsNotice,
  takeSecretStorageNotice,
  templateToPreset,
  upsertUserProvider,
  writeUserConfigFile,
} from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { assertCwdInGrantScope, assertInitialized, requireSession, type ServerContext } from "../context.js";
import { loadConfigSafe } from "../loadConfigSafe.js";
import { probeSandboxStatusWire, type SandboxStatusWire, toSandboxStatusWire } from "../sandboxWire.js";
import type { ConfigDeleteProviderParams, ConfigSetActiveParams, ConfigUpsertProviderParams } from "../wireTypes.js";

async function loadConfigForCtx(ctx: ServerContext, cwd: string) {
  const opts = {
    ...(ctx.configProfile !== undefined ? { profile: ctx.configProfile } : {}),
    ...(ctx.configPatch !== undefined ? { patch: ctx.configPatch } : {}),
  };
  if (opts.profile !== undefined || opts.patch !== undefined) {
    return await loadConfigWithSources(cwd, undefined, opts);
  }
  return await loadConfigWithSources(cwd);
}

// Local runtime discovery is a localhost network probe that also rewrites the
// user config when a runtime is found. `config/get` is called by several UI
// panes on mount, so coalesce concurrent calls and avoid re-probing within a
// short window for the same config home.
let localDiscoveryInFlight: Promise<unknown> | null = null;
let localDiscoveryAt = 0;
let localDiscoveryHome = "";
const LOCAL_DISCOVERY_TTL_MS = 5_000;

async function refreshLocalRuntimes(): Promise<void> {
  const home = process.env.CODEPILOT_HOME?.trim() || homedir();
  const now = Date.now();
  if (localDiscoveryInFlight && localDiscoveryHome === home) {
    await localDiscoveryInFlight;
    return;
  }
  if (localDiscoveryHome === home && now - localDiscoveryAt < LOCAL_DISCOVERY_TTL_MS) return;
  localDiscoveryHome = home;
  const run = persistDiscoveredLocalRuntimes()
    .catch(() => [])
    .finally(() => {
      localDiscoveryAt = Date.now();
      if (localDiscoveryInFlight === run) localDiscoveryInFlight = null;
    });
  localDiscoveryInFlight = run;
  await run;
}

export async function handleConfigGet(
  ctx: ServerContext,
  params: { cwd?: string | undefined } = {},
): Promise<{
  active: {
    provider?: string | undefined;
    model?: string | undefined;
    smallModel?: string | undefined;
    baseURL?: string | undefined;
    providerId?: string | undefined;
    hasApiKey: boolean;
    apiKeyHint?: string | undefined;
    onboardedAt?: string | undefined;
  };
  providers: Record<string, ReturnType<typeof redactProviderPreset>>;
  selectableModels: ReturnType<typeof listSelectableModels>;
  templates: Awaited<ReturnType<typeof listProviderTemplates>>;
  imageGen: {
    baseURL?: string | undefined;
    model?: string | undefined;
    enabled: boolean;
    hasApiKey: boolean;
  };
  browser: {
    enabled: boolean;
    backend: "auto" | "playwright" | "desktop";
    headless: boolean;
    profile: "isolated" | "persistent";
    allowLocal: boolean;
    tunnel: boolean;
    openLinksIn: "system" | "browser";
    extensions: string[];
  };
  webSearch: {
    provider?: string | undefined;
    hasApiKey: boolean;
    customUrl?: string | undefined;
    engineId?: string | undefined;
    custom?: CustomSearchTemplate | undefined;
    env?: Record<string, string> | undefined;
    engines: Awaited<ReturnType<typeof listSearchEngines>>;
  };
  sandbox: SandboxStatusWire;
  permissionMode: ResolvedCodepilotConfig["permissionMode"];
  statusLine?: unknown;
}> {
  assertInitialized(ctx);
  assertCwdInGrantScope(ctx, params?.cwd);
  const cwd = params?.cwd ?? ctx.defaultCwd;
  await refreshLocalRuntimes();
  let config: ResolvedCodepilotConfig;
  try {
    const loaded = await loadConfigForCtx(ctx, cwd);
    config = loaded.config;
  } catch (loadErr) {
    // The fallback must not swallow the reason silently — an empty config
    // response with no diagnosable cause is how load failures hid for days.
    logConfigGetDiagnostics("error", cwd, loadErr);
    config =
      ((await loadConfigSafe(cwd, {
        ...(ctx.configProfile !== undefined ? { profile: ctx.configProfile } : {}),
        ...(ctx.configPatch !== undefined ? { patch: ctx.configPatch } : {}),
      })) as ResolvedCodepilotConfig) ?? {};
  }
  const remoteClient = Boolean(ctx.remoteGrant);
  const providers: Record<string, ReturnType<typeof redactProviderPreset>> = {};
  for (const [id, preset] of Object.entries(config.providers ?? {})) {
    const redacted = redactProviderPreset(preset);
    // Header values often carry raw authorization keys; they are editable only
    // by the local operator.
    if (remoteClient) delete redacted.headers;
    providers[id] = redacted;
  }
  const { hasApiKey, apiKeyHint } = (() => {
    const key = config.apiKey;
    if (!key) return { hasApiKey: false as const };
    return {
      hasApiKey: true as const,
      apiKeyHint: key.length <= 4 ? "****" : key.slice(-4),
    };
  })();
  // Plugin-contributed templates merge on top of the bundled + GitHub catalog
  // (namespaced ids, pure data — no plugin code runs).
  const pluginTemplates = await collectPluginProviderTemplates(cwd).catch(() => []);
  const templates = await listProviderTemplates({ overlay: pluginTemplates });
  const searchEngines = await listSearchEngines().catch(() => []);
  return {
    active: {
      provider: config.provider,
      model: config.model,
      smallModel: config.smallModel,
      baseURL: config.baseURL,
      providerId: findProviderIdForFlat(config),
      hasApiKey,
      apiKeyHint,
      // The first-run marker so a remote client (TUI) can tell whether the user
      // has already completed onboarding instead of re-showing the setup guide.
      onboardedAt: config.onboardedAt,
    },
    providers,
    selectableModels: listSelectableModels(config),
    templates,
    imageGen: {
      baseURL: config.imageGen?.baseURL,
      model: config.imageGen?.model,
      enabled: config.imageGen?.enabled !== false,
      hasApiKey: !!config.imageGen?.apiKey,
    },
    browser: {
      enabled: config.browser?.enabled === true,
      backend: config.browser?.backend ?? "auto",
      headless: config.browser?.headless !== false,
      profile: config.browser?.profile ?? "isolated",
      allowLocal: config.browser?.allowLocal === true,
      tunnel: config.browser?.tunnel !== false,
      openLinksIn: config.browser?.openLinksIn ?? "browser",
      extensions: config.browser?.extensions ?? [],
    },
    webSearch: {
      provider: config.webSearch?.provider,
      hasApiKey: !!config.webSearch?.apiKey,
      ...(remoteClient ? {} : { customUrl: config.webSearch?.custom?.url }),
      engineId: config.webSearch?.engineId,
      // Full template + env so local settings can edit catalog/custom engines
      // without re-bundling the catalog shape. apiKey stays redacted.
      ...(remoteClient
        ? {}
        : {
            custom: config.webSearch?.custom,
            env: config.webSearch?.env,
          }),
      engines: searchEngines,
    },
    // Default mirrors core's resolveSandbox default (workspace-write).
    sandbox: probeSandboxStatusWire(config.sandbox?.mode ?? "workspace-write", config.sandbox, cwd),
    permissionMode: config.permissionMode ?? "auto",
    ...(config.statusLine !== undefined ? { statusLine: config.statusLine } : {}),
  };
}

/** Browser automation settings. Same merge-and-write shape as the sandbox
 * setter: patch keys merge onto the stored browser object, absent keys keep
 * stored values. Takes effect for sessions started after the write — live
 * sessions already resolved their browser manager at creation. */
export async function handleConfigSetBrowser(
  ctx: ServerContext,
  params: {
    enabled?: boolean | undefined;
    backend?: "auto" | "playwright" | "desktop" | undefined;
    headless?: boolean | undefined;
    profile?: "isolated" | "persistent" | undefined;
    allowLocal?: boolean | undefined;
    tunnel?: boolean | undefined;
    openLinksIn?: "system" | "browser" | undefined;
    extensions?: string[] | undefined;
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
  assertInitialized(ctx);
  const { raw } = await readUserConfigFile();
  const prev = raw.browser && typeof raw.browser === "object" ? { ...(raw.browser as Record<string, unknown>) } : {};
  for (const key of ["enabled", "backend", "headless", "profile", "allowLocal", "tunnel", "openLinksIn", "extensions"] as const) {
    if (params?.[key] !== undefined) prev[key] = params[key];
  }
  raw.browser = prev;
  await writeUserConfigFile(raw);
  return {
    browser: {
      enabled: prev.enabled === true,
      backend: (prev.backend as string) ?? "auto",
      headless: prev.headless !== false,
      profile: (prev.profile as string) ?? "isolated",
      allowLocal: prev.allowLocal === true,
      tunnel: prev.tunnel !== false,
      openLinksIn: (prev.openLinksIn as string) ?? "browser",
      extensions: Array.isArray(prev.extensions) ? (prev.extensions as string[]) : [],
    },
  };
}

export async function handleConfigSetSandbox(
  ctx: ServerContext,
  params: {
    mode?: "off" | "workspace-write" | "read-only" | undefined;
    sessionId?: string | undefined;
  },
): Promise<{ sandbox: SandboxStatusWire }> {
  assertInitialized(ctx);
  const mode = params?.mode;
  if (mode !== "off" && mode !== "workspace-write" && mode !== "read-only") {
    throw new RpcError(ErrorCode.InvalidParams, `sandbox mode must be one of: off, workspace-write, read-only`);
  }
  // Persist to the user config (next session inherits it) — same merge-and-write
  // pattern as config/setImageGen; other sandbox settings are preserved.
  const { raw } = await readUserConfigFile();
  const prev = raw.sandbox && typeof raw.sandbox === "object" ? { ...(raw.sandbox as Record<string, unknown>) } : {};
  prev.mode = mode;
  raw.sandbox = prev;
  await writeUserConfigFile(raw);
  // Hot-apply to the live session when the client names one, so the switch takes
  // effect immediately (from the next bash command) rather than next session.
  let status: SandboxStatusWire;
  if (params.sessionId) {
    const session = requireSession(ctx, params.sessionId);
    status = toSandboxStatusWire(session.sandbox.setSandboxMode(mode));
  } else {
    status = probeSandboxStatusWire(mode, prev, ctx.defaultCwd);
  }
  return { sandbox: status };
}

export async function handleConfigUpsertProvider(
  ctx: ServerContext,
  params: ConfigUpsertProviderParams,
): Promise<{
  providers: Record<string, ReturnType<typeof redactProviderPreset>>;
}> {
  assertInitialized(ctx);
  if (!params?.id || !params.preset?.provider) {
    throw new RpcError(ErrorCode.InvalidParams, "id and preset.provider required");
  }
  const preset: ProviderPreset = { ...params.preset };
  // Guided setup must never clear what the user already configured.
  // Inheritance reads the RAW file — the schema loader strips keys it does
  // not know, which would destroy forward-compatible and provider-specific
  // customizations before the merge ever saw them.
  let storedRaw: Record<string, unknown> | undefined;
  try {
    const { raw } = await readUserConfigFile();
    const storedProviders = raw.providers as Record<string, unknown> | undefined;
    const entry = storedProviders?.[params.id];
    if (entry && typeof entry === "object") storedRaw = { ...(entry as Record<string, unknown>) };
  } catch {
    /* ignore — a missing or unreadable file just means nothing to inherit */
  }
  if ((!preset.apiKey || preset.apiKey === "") && typeof storedRaw?.apiKey === "string" && storedRaw.apiKey) {
    preset.apiKey = storedRaw.apiKey;
  }
  if (storedRaw) {
    // Keys absent from the client payload inherit the stored value outright.
    for (const [key, value] of Object.entries(storedRaw)) {
      if (key === "apiKey") continue;
      if ((preset as Record<string, unknown>)[key] === undefined) {
        (preset as Record<string, unknown>)[key] = value;
      }
    }
    // The wizard pre-fills its form with template defaults and posts them
    // back verbatim — a payload scalar that exactly equals the template
    // default is an untouched field, not a user choice, so a differing
    // stored value is a customization and wins. Model selection arrays are
    // excluded: those ARE the wizard's deliberate payload.
    const templates = await listProviderTemplates({}).catch(() => [] as Awaited<ReturnType<typeof listProviderTemplates>>);
    // The precise path is the template the wizard says it used; the wire
    // schema strips that field, so the operative match is by provider —
    // a payload scalar echoing ANY same-provider template's default is an
    // untouched field either way.
    const templateId = (preset as Record<string, unknown>).fromTemplate;
    const candidates = templates.filter((t) => (typeof templateId === "string" && templateId ? t.id === templateId : false) || t.provider === preset.provider);
    for (const key of ["baseURL", "smallModel", "apiStyle", "bedrockApi"] as const) {
      const incoming = (preset as Record<string, unknown>)[key];
      const storedValue = storedRaw[key];
      if (incoming === undefined || storedValue === undefined || incoming === storedValue) continue;
      const echoesTemplate = candidates.some((t) => (t as unknown as Record<string, unknown>)[key] === incoming);
      if (echoesTemplate) {
        (preset as Record<string, unknown>)[key] = storedValue;
      }
    }
  }
  const providers = await upsertUserProvider(params.id, preset);
  if (params.setActive) {
    const activeModel = preset.model;
    await setUserActiveEndpoint({
      providerId: params.id,
      provider: preset.provider,
      model: activeModel,
      smallModel: preset.smallModel,
      baseURL: preset.baseURL,
      apiKey: preset.apiKey,
      apiStyle: preset.apiStyle,
      bedrockApi: preset.bedrockApi,
      headers: preset.headers,
      contextWindow: activeModel ? preset.modelCapabilities?.[activeModel]?.contextWindow : undefined,
    });
    if (params.sessionId) {
      const session = ctx.sessions.get(params.sessionId);
      if (session) {
        await session.models.setEndpoint({
          providerId: params.id,
          model: activeModel ?? session.models.getModel(),
        });
      }
    }
  }
  const redacted: Record<string, ReturnType<typeof redactProviderPreset>> = {};
  for (const [id, p] of Object.entries(providers)) {
    redacted[id] = redactProviderPreset(p);
  }
  return { providers: redacted };
}

export async function handleConfigDeleteProvider(
  ctx: ServerContext,
  params: ConfigDeleteProviderParams,
): Promise<{
  providers: Record<string, ReturnType<typeof redactProviderPreset>>;
}> {
  assertInitialized(ctx);
  if (!params?.id) {
    throw new RpcError(ErrorCode.InvalidParams, "id required");
  }
  const providers = await deleteUserProvider(params.id);
  const redacted: Record<string, ReturnType<typeof redactProviderPreset>> = {};
  for (const [id, p] of Object.entries(providers)) {
    redacted[id] = redactProviderPreset(p);
  }
  return { providers: redacted };
}

export async function handleConfigListRemoteModels(
  ctx: ServerContext,
  params: {
    providerId?: string | undefined;
    provider?: ProviderName | undefined;
    baseURL?: string | undefined;
    apiKey?: string | undefined;
    headers?: Record<string, string> | undefined;
  } = {},
): Promise<{
  models: Array<{
    id: string;
    contextWindowMax?: number | undefined;
    modalities?: Array<"text" | "image" | "audio" | "video"> | undefined;
    maxOutputTokens?: number | undefined;
  }>;
}> {
  assertInitialized(ctx);
  let provider: ProviderName = params.provider ?? "openai";
  let baseURL = params.baseURL;
  let apiKey = params.apiKey;
  let headers = params.headers;
  if (params.providerId) {
    const tmpl = (await listProviderTemplates()).find((t) => t.id === params.providerId);
    if (tmpl) {
      provider = tmpl.provider;
      baseURL = baseURL || tmpl.baseURL;
    }
    try {
      const loaded = await loadConfigWithSources(ctx.defaultCwd);
      const saved = loaded.config.providers?.[params.providerId];
      if (saved) {
        provider = saved.provider ?? provider;
        baseURL = baseURL || saved.baseURL;
        if (!apiKey) apiKey = saved.apiKey;
        if (!headers) headers = saved.headers;
      }
    } catch {
      /* ignore */
    }
  }
  if (provider === "openai" && !baseURL) {
    throw new RpcError(
      ErrorCode.InvalidParams,
      "baseURL required to list models for OpenAI-compatible providers " + "(they have no fixed endpoint; Anthropic/Copilot/Gemini use their vendor default)",
    );
  }
  try {
    const models = await listRemoteModels({
      provider,
      baseURL,
      apiKey,
      headers,
    });
    return { models };
  } catch (err) {
    throw new RpcError(ErrorCode.InternalError, err instanceof Error ? err.message : String(err));
  }
}

export async function handleConfigSetImageGen(
  ctx: ServerContext,
  params: {
    baseURL?: string | undefined;
    apiKey?: string | undefined;
    model?: string | undefined;
    enabled?: boolean | undefined;
  },
): Promise<{
  imageGen: {
    baseURL?: string | undefined;
    model?: string | undefined;
    enabled: boolean;
    hasApiKey: boolean;
  };
}> {
  assertInitialized(ctx);
  const { raw } = await readUserConfigFile();
  const prev = (raw.imageGen as ImageGenConfig | undefined) ?? {};
  // Preserve the stored key when the client sends an empty placeholder.
  const apiKey = params.apiKey === undefined || params.apiKey === "" ? prev.apiKey : params.apiKey.trim();
  const next: ImageGenConfig = {
    baseURL: params.baseURL?.trim() || prev.baseURL,
    apiKey,
    model: params.model?.trim() || prev.model,
    enabled: params.enabled ?? prev.enabled ?? true,
  };
  raw.imageGen = next;
  await writeUserConfigFile(raw);
  return {
    imageGen: {
      baseURL: next.baseURL,
      model: next.model,
      enabled: next.enabled !== false,
      hasApiKey: !!next.apiKey,
    },
  };
}

/**
 * Persist the web_search backend to the shared user config, so every client
 * (TUI / web / desktop) that follows the same daemon inherits it. Writing an
 * empty apiKey preserves the stored one; a `custom` template is stored verbatim.
 * Pass `provider`/`engineId`/`env`/`custom` as `null` to clear those fields.
 */
export async function handleConfigSetWebSearch(
  ctx: ServerContext,
  params: {
    provider?: WebSearchConfig["provider"] | null | undefined;
    apiKey?: string | undefined;
    cx?: string | undefined;
    engineId?: string | null | undefined;
    env?: Record<string, string> | null | undefined;
    custom?: CustomSearchTemplate | null | undefined;
  },
): Promise<{
  webSearch: {
    provider?: string | undefined;
    hasApiKey: boolean;
    customUrl?: string | undefined;
    engineId?: string | undefined;
    custom?: CustomSearchTemplate | undefined;
    env?: Record<string, string> | undefined;
  };
}> {
  assertInitialized(ctx);
  const { raw } = await readUserConfigFile();
  const prev = (raw.webSearch as WebSearchConfig | undefined) ?? {};
  const apiKey = params.apiKey === undefined || params.apiKey === "" ? prev.apiKey : params.apiKey.trim();
  const next: WebSearchConfig = { ...prev };
  if (params.provider !== undefined) {
    next.provider = params.provider === null ? undefined : params.provider;
  }
  if (apiKey !== undefined) next.apiKey = apiKey;
  if (params.cx !== undefined) next.cx = params.cx.trim() || undefined;
  if (params.custom !== undefined) {
    next.custom = params.custom === null ? undefined : params.custom;
  }
  if (params.engineId !== undefined) {
    next.engineId = params.engineId === null || params.engineId === "" ? undefined : params.engineId;
  }
  if (params.env !== undefined) {
    if (params.env === null) {
      next.env = undefined;
    } else {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(params.env)) {
        const key = k.trim();
        const val = typeof v === "string" ? v.trim() : "";
        if (key && val) cleaned[key] = val;
      }
      next.env = Object.keys(cleaned).length > 0 ? cleaned : undefined;
    }
  }
  // DuckDuckGo is keyless; clear a stale key/template so it doesn't leak through.
  if (next.provider === "duckduckgo") {
    next.apiKey = undefined;
    next.custom = undefined;
    next.engineId = undefined;
    next.env = undefined;
  }
  raw.webSearch = next;
  await writeUserConfigFile(raw);
  return {
    webSearch: {
      provider: next.provider,
      hasApiKey: !!next.apiKey,
      customUrl: next.custom?.url,
      engineId: next.engineId,
      custom: next.custom,
      env: next.env,
    },
  };
}

/**
 * Stamp the first-run marker in the shared user config so every client (TUI /
 * web / desktop) following the same daemon knows onboarding is done and does
 * not re-show its setup guide. Idempotent; keeps an existing marker.
 */
export async function handleConfigSetOnboarded(ctx: ServerContext, params: { onboardedAt?: string | undefined }): Promise<{ onboardedAt: string }> {
  assertInitialized(ctx);
  const { raw } = await readUserConfigFile();
  const existing = typeof raw.onboardedAt === "string" ? raw.onboardedAt : undefined;
  const stamp = existing ?? params.onboardedAt ?? new Date().toISOString();
  raw.onboardedAt = stamp;
  await writeUserConfigFile(raw);
  return { onboardedAt: stamp };
}

export async function handleConfigSetActive(ctx: ServerContext, params: ConfigSetActiveParams): Promise<{ model: string; providerId: string }> {
  assertInitialized(ctx);
  if (!params?.providerId) {
    throw new RpcError(ErrorCode.InvalidParams, "providerId required");
  }
  const cwd = ctx.defaultCwd;
  let preset: ProviderPreset | undefined;
  try {
    const loaded = await loadConfigWithSources(cwd);
    preset = loaded.config.providers?.[params.providerId];
  } catch {
    /* ignore */
  }
  if (!preset) {
    // Allow activating a freshly-templated id that isn't saved yet by
    // looking up catalog templates.
    const tmpl = (await listProviderTemplates()).find((t) => t.id === params.providerId);
    if (tmpl) {
      preset = templateToPreset(tmpl);
      await upsertUserProvider(params.providerId, preset);
    }
  }
  if (!preset) {
    throw new RpcError(ErrorCode.InvalidParams, `unknown provider preset: ${params.providerId}`);
  }
  const model = params.model ?? preset.model ?? preset.models?.[0];
  if (!model) {
    throw new RpcError(ErrorCode.InvalidParams, `no model specified for provider "${params.providerId}"; pass a model or set one in the provider preset`);
  }
  const contextWindow = preset.modelCapabilities?.[model]?.contextWindow;
  if (params.persist !== false) {
    await setUserActiveEndpoint({
      providerId: params.providerId,
      provider: preset.provider as ProviderName,
      model,
      smallModel: preset.smallModel,
      baseURL: preset.baseURL,
      apiKey: preset.apiKey,
      apiStyle: preset.apiStyle,
      bedrockApi: preset.bedrockApi,
      headers: preset.headers,
      contextWindow,
    });
  }
  if (params.sessionId) {
    const session = requireSession(ctx, params.sessionId);
    await session.models.setEndpoint({ providerId: params.providerId, model });
    return { model: session.models.getModel(), providerId: params.providerId };
  }
  return { model, providerId: params.providerId };
}

/** Load failures land in a file because a packaged Electron main process has
 * no recoverable stdout — console output never reaches anywhere the operator
 * can read. Errors only, capped to keep repeated failures from growing the
 * file without bound; best-effort and never throws. */
function logConfigGetDiagnostics(outcome: "error", cwd: string | undefined, error?: unknown): void {
  try {
    const home = join(process.env.CODEPILOT_HOME?.trim() || homedir(), ".codepilot");
    const logsDir = join(home, "logs");
    const path = join(logsDir, "config-get.log");
    mkdirSync(logsDir, { recursive: true });
    const line = JSON.stringify({
      at: new Date().toISOString(),
      outcome,
      cwd: cwd ?? null,
      home: homedir(),
      error: error ? String(error).slice(0, 500) : undefined,
    });
    let size = 0;
    try {
      size = statSync(path).size;
    } catch {
      /* absent: start a fresh file */
    }
    if (size > 2_000_000) writeFileSync(path, `${line}\n`, "utf8");
    else appendFileSync(path, `${line}\n`, "utf8");
  } catch {
    /* diagnostics must never break the RPC */
  }
}

export async function handleConfigResolveModelTarget(
  ctx: ServerContext,
  params: { cwd?: string | undefined; model: string },
): Promise<{ model: string; providerId?: string | undefined }> {
  assertInitialized(ctx);
  if (!params?.model?.trim()) {
    throw new RpcError(ErrorCode.InvalidParams, "model required");
  }
  assertCwdInGrantScope(ctx, params?.cwd);
  const loaded = await loadConfigForCtx(ctx, params.cwd ?? ctx.defaultCwd);
  return resolveModelTarget(loaded.config, params.model);
}

export async function handleConfigSelectableModels(
  ctx: ServerContext,
  params: { cwd?: string | undefined } = {},
): Promise<{ models: ReturnType<typeof listSelectableModels> }> {
  assertInitialized(ctx);
  assertCwdInGrantScope(ctx, params?.cwd);
  const loaded = await loadConfigForCtx(ctx, params?.cwd ?? ctx.defaultCwd);
  return { models: listSelectableModels(loaded.config) };
}

export async function handleConfigStartupNotices(ctx: ServerContext): Promise<{ network?: string | undefined; secretStorage?: string | undefined }> {
  assertInitialized(ctx);
  const loaded = await loadConfigForCtx(ctx, ctx.defaultCwd);
  const network = await takeNetworkDefaultsNotice(loaded.config);
  const secretStorage = await takeSecretStorageNotice();
  return {
    ...(network !== undefined ? { network } : {}),
    ...(secretStorage !== undefined ? { secretStorage } : {}),
  };
}
