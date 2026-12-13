import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { registerCredentialRefresher, registerProviderCatalogAuth } from "./providerPorts.js";
import { AnthropicProvider } from "./anthropic.js";
import { createAwsSigV4Fetch } from "./awsSigV4.js";
import { withProviderCapabilities } from "./capabilities.js";
import {
  COPILOT_BASE_URL,
  COPILOT_HEADERS,
  CopilotProvider,
  exchangeCopilotToken,
} from "./copilot.js";
import { refreshChatGptIfExpiring, subscriptionFamilyFor, subscriptionTokenResolver } from "./chatgptRefresh.js";
import { withProviderErrorTaxonomy } from "./errorTaxonomy.js";
import { assertVirtualModelConfig, isVirtualModelId, resolveWireModel } from "./virtualModels.js";
import { FallbackProvider } from "./fallback.js";
import { GeminiProvider } from "./gemini.js";
import { OpenAIProvider } from "./openai.js";
import type { ChatProvider, PreparedProviderCall, ProviderCallPurpose } from "@codepilot/contracts/chatProvider.js";
import type { ModelCapabilities } from "@codepilot/contracts/modelCapabilities.js";
import type { ReasoningWire } from "@codepilot/contracts/modelReasoning.js";
import { resolveConfiguredModelCapabilities } from "./activeProvider.js";
import {
  isVertexAnthropicBaseURL,
  isVertexGeminiBaseURL,
  resolveVertexAccessToken,
} from "./vertexAuth.js";

registerProviderCatalogAuth({
  createBedrockSignedFetch: createAwsSigV4Fetch,
  resolveVertexAccessToken,
  isVertexAnthropicBaseURL,
  isVertexGeminiBaseURL,
  exchangeCopilotToken,
  copilotBaseURL: COPILOT_BASE_URL,
  copilotHeaders: COPILOT_HEADERS,
});
registerCredentialRefresher(refreshChatGptIfExpiring);

/** Resolve the AWS region for Bedrock from an explicit baseURL host or the
 * standard env chain. Accepts both `bedrock-runtime.` and bare `bedrock.`
 * hosts — callers rebuild the runtime URL from the region either way, so the
 * broader match never misroutes. Exported as the single source of truth:
 * provider construction and the model catalog must never maintain separate
 * copies of this regex — a copied regex drifts, and a drifted region means
 * signing against the wrong endpoint. */
export function bedrockRegion(baseURL: string | undefined): string | undefined {
  const env = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (!baseURL) return env;
  try {
    const host = new URL(baseURL).hostname;
    return /^bedrock(?:-runtime)?\.([a-z0-9-]+)\.amazonaws\.com$/.exec(host)?.[1] ?? env;
  } catch {
    return env;
  }
}

export function buildProvider(config: CodepilotConfig) {
  assertVirtualModelConfig(config);
  const primary = withProviderErrorTaxonomy(withProviderCapabilities(buildSingleProvider(config), config));
  const chain = [primary];
  for (const fb of config.fallbacks ?? []) {
    const fallbackConfig = { ...config, ...fb };
    chain.push(withProviderErrorTaxonomy(withProviderCapabilities(buildSingleProvider(fallbackConfig), fallbackConfig)));
  }
  if (chain.length === 1) return withProviderErrorTaxonomy(primary);
  return withProviderErrorTaxonomy(
    new FallbackProvider(
      chain,
      (from, to, reason, kind) => {
        process.stderr.write(`[provider] failover ${from} → ${to} (${kind}): ${reason}\n`);
      },
      config.fallbackPolicy?.onQuota ?? "fail",
    ),
  );
}

// ---------------------------------------------------------------------------
// Declarative provider registry: adding a vendor is one factory line —
// no switch edits, no shared plumbing re-typed. Unknown ids fail loud.
// ---------------------------------------------------------------------------

/** Retry/stream plumbing every wire provider constructor accepts. One source
 * because the semantics are one concern: a per-vendor copy would drift, and a
 * missing field silently changes retry behavior for that vendor alone. */
function retryStreamParams(config: CodepilotConfig) {
  return {
    maxRetries: config.maxRetries,
    baseDelayMs: config.baseRetryDelayMs,
    maxDelayMs: config.maxRetryDelayMs,
    abortOnDelayMs: config.retryAbortOnDelayMs,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs,
  };
}

function bedrockFactory(config: CodepilotConfig): ChatProvider {
  const region = bedrockRegion(config.baseURL);
  const baseURL =
    config.baseURL ??
    (region ? `https://bedrock-runtime.${region}.amazonaws.com/openai/v1` : undefined);
  if (!baseURL || !region) {
    throw new Error(
      "Bedrock: set baseURL (https://bedrock-runtime.<region>.amazonaws.com/openai/v1) " +
        "or AWS_REGION/AWS_DEFAULT_REGION.",
    );
  }
  if (config.bedrockApi === "messages") {
    const runtimeURL =
      config.baseURL ?? `https://bedrock-runtime.${region}.amazonaws.com`;
    return new AnthropicProvider({
      apiKey: config.apiKey,
      baseURL: runtimeURL,
      bedrock: { region },
      fetch: config.apiKey ? undefined : createAwsSigV4Fetch({ region }),
      defaultModel: config.model,
      smallModel: config.smallModel ?? config.model,
      cacheTtl: config.promptCache?.ttl,
      headers: config.headers,
      ...retryStreamParams(config),
    });
  }
  return new OpenAIProvider({
    apiStyle: "openai",
    // An explicit Bedrock API key uses Bearer auth; otherwise sign with
    // the standard AWS credential chain.
    auth: config.apiKey ? "bearer" : "signed",
    fetch: config.apiKey ? undefined : createAwsSigV4Fetch({ region }),
    apiKey: config.apiKey ?? "",
    baseURL,
    defaultModel: config.model,
    smallModel: config.smallModel ?? config.model,
    headers: config.headers,
    ...retryStreamParams(config),
  });
}

/** The declarative table: `config.provider` value → constructor. Adding a
 * provider is exactly one entry here plus its implementation module. */
const PROVIDER_REGISTRY: Record<string, (config: CodepilotConfig) => ChatProvider> = {
  openai: (config) =>
    new OpenAIProvider({
      // "responses" selects the /v1/responses dialect; default chat.
      apiStyle: config.apiStyle === "responses" ? "responses" : "openai",
      // Subscription-backed presets resolve credentials per call: the bundle
      // on disk is the source of truth and tokens expire inside long sessions
      // — a construction-time snapshot would retry a dead token for hours.
      // Non-subscription presets never carry a bundle, so the resolver is a
      // no-op and the static key stands.
      ...(() => {
        const family = subscriptionFamilyFor(
          (config as { activeProvider?: string }).activeProvider,
        );
        return family ? { resolveApiKey: subscriptionTokenResolver(family) } : {};
      })(),
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      defaultModel: config.model,
      smallModel: config.smallModel ?? config.model,
      headers: config.headers,
      ...retryStreamParams(config),
    }),
  azure: (config) =>
    // Azure OpenAI speaks the same wire protocol as OpenAI; it differs only
    // in URL shape (deployment + api-version) and auth header. Reuse the
    // OpenAI provider in "azure" dialect.
    new OpenAIProvider({
      apiStyle: "azure",
      azureApiVersion: config.azureApiVersion,
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      defaultModel: config.model,
      smallModel: config.smallModel ?? config.model,
      headers: config.headers,
      ...retryStreamParams(config),
    }),
  copilot: (config) =>
    new CopilotProvider({
      githubToken: config.apiKey,
      defaultModel: config.model,
      smallModel: config.smallModel ?? config.model,
      ...retryStreamParams(config),
    }),
  bedrock: bedrockFactory,
  gemini: (config) =>
    new GeminiProvider({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      defaultModel: config.model,
      smallModel: config.smallModel ?? config.model,
      headers: config.headers,
      ...retryStreamParams(config),
    }),
  anthropic: (config) =>
    new AnthropicProvider({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      defaultModel: config.model,
      smallModel: config.smallModel ?? config.model,
      cacheTtl: config.promptCache?.ttl,
      headers: config.headers,
      ...retryStreamParams(config),
    }),
};

export function buildSingleProvider(config: CodepilotConfig): ChatProvider {
  // Provider construction never sees a virtual id: resolve the physical
  // model once here so `defaultModel`/aux paths that bypass the agent loop's
  // per-request resolution still send a real model on the wire. The session
  // config object itself keeps the virtual selection — this copy is local.
  if (isVirtualModelId(config.model)) {
    config = { ...config, model: resolveWireModel(config, config.model ?? "") };
  }
  const provider = config.provider ?? "anthropic";
  const factory = PROVIDER_REGISTRY[provider];
  if (!factory) {
    // Fail loud, never silently construct the wrong vendor: a typo'd provider
    // falling through to Anthropic meant auth failures surfaces as billing
    // errors against the wrong account.
    throw new Error(
      `unknown provider "${provider}" — registered: ${Object.keys(PROVIDER_REGISTRY).sort().join(", ")}`,
    );
  }
  return factory(config);
}

export function buildSmallProvider(config: CodepilotConfig) {
  const smallConfig = config.smallModel
    ? { ...config, model: config.smallModel }
    : config;
  return withProviderErrorTaxonomy(withProviderCapabilities(buildSingleProvider(smallConfig), smallConfig));
}

/** Bind one provider generation to the model metadata and request defaults
 * resolved from the same configuration snapshot. The returned object is the
 * unit the agent loop consumes: adapter, wire model, context window, defaults,
 * and headers cannot drift into different generations mid-turn. */
export function prepareCall(
  config: CodepilotConfig,
  purpose: ProviderCallPurpose = "primary",
  options: {
    resolveReasoningWire?: (wireModel: string) => ReasoningWire | undefined;
  } = {},
): PreparedProviderCall {
  const effectiveConfig = purpose === "small" && config.smallModel
    ? { ...config, model: config.smallModel }
    : config;
  const adapter = purpose === "small" ? buildSmallProvider(effectiveConfig) : buildProvider(effectiveConfig);
  const model = effectiveConfig.model ?? adapter.defaultModel;
  const wireModel = resolveWireModel(effectiveConfig, adapter.defaultModel);
  const capabilities = resolveConfiguredModelCapabilities<ModelCapabilities>(effectiveConfig, wireModel);
  const configuredWindow = typeof effectiveConfig.contextWindow === "number" && effectiveConfig.contextWindow > 0
    ? effectiveConfig.contextWindow
    : undefined;
  const contextWindow = configuredWindow ?? capabilities?.contextWindow;
  const defaults: {
    maxTokens?: number;
    maxOutputTokens?: number;
    reasoningEffort?: CodepilotConfig["reasoningEffort"];
    thinkingBudget?: number;
    reasoningWire?: ReasoningWire;
  } = {};
  if (effectiveConfig.maxTokens !== undefined) defaults.maxTokens = effectiveConfig.maxTokens;
  if (capabilities?.maxOutputTokens !== undefined) defaults.maxOutputTokens = capabilities.maxOutputTokens;
  if (effectiveConfig.reasoningEffort !== undefined) defaults.reasoningEffort = effectiveConfig.reasoningEffort;
  if (effectiveConfig.thinkingBudget !== undefined) defaults.thinkingBudget = effectiveConfig.thinkingBudget;
  const reasoningWire = options.resolveReasoningWire?.(wireModel);
  if (reasoningWire !== undefined) defaults.reasoningWire = reasoningWire;
  return Object.freeze({
    purpose,
    adapter,
    model,
    wireModel,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    defaults: Object.freeze(defaults),
    headers: Object.freeze({ ...(effectiveConfig.headers ?? {}) }),
  });
}
