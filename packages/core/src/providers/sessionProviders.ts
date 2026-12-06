import type { CodepilotConfig } from "../types.js";
import { registerCredentialRefresher, registerProviderCatalogAuth } from "../config/providerPorts.js";
import { AnthropicProvider } from "./anthropic.js";
import { createAwsSigV4Fetch } from "./awsSigV4.js";
import { withProviderCapabilities } from "./capabilities.js";
import {
  COPILOT_BASE_URL,
  COPILOT_HEADERS,
  CopilotProvider,
  exchangeCopilotToken,
} from "./copilot.js";
import { refreshChatGptIfExpiring } from "./chatgptRefresh.js";
import { withProviderErrorTaxonomy } from "./errorTaxonomy.js";
import { assertVirtualModelConfig, isVirtualModelId, resolveWireModel } from "../config/virtualModels.js";
import { FallbackProvider } from "./fallback.js";
import { GeminiProvider } from "./gemini.js";
import { OpenAIProvider } from "./openai.js";
import type { ChatProvider } from "./types.js";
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

function bedrockRegion(baseURL: string | undefined): string | undefined {
  const env = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (!baseURL) return env;
  try {
    const host = new URL(baseURL).hostname;
    const m = /^bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com$/.exec(host);
    return m?.[1] ?? env;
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

export function buildSingleProvider(config: CodepilotConfig): ChatProvider {
  // Provider construction never sees a virtual id: resolve the physical
  // model once here so `defaultModel`/aux paths that bypass the agent loop's
  // per-request resolution still send a real model on the wire. The session
  // config object itself keeps the virtual selection — this copy is local.
  if (isVirtualModelId(config.model)) {
    config = { ...config, model: resolveWireModel(config, config.model ?? "") };
  }
  const provider = config.provider ?? "anthropic";
  switch (provider) {
    case "openai":
      return new OpenAIProvider({
        // "responses" selects the /v1/responses dialect; default chat.
        apiStyle: config.apiStyle === "responses" ? "responses" : "openai",
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        defaultModel: config.model,
        smallModel: config.smallModel ?? config.model,
        headers: config.headers,
        maxRetries: config.maxRetries,
        baseDelayMs: config.baseRetryDelayMs,
        maxDelayMs: config.maxRetryDelayMs,
        abortOnDelayMs: config.retryAbortOnDelayMs,
          streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      });
    case "azure":
      // Azure OpenAI speaks the same wire protocol as OpenAI; it differs only
      // in URL shape (deployment + api-version) and auth header. Reuse the
      // OpenAI provider in "azure" dialect.
      return new OpenAIProvider({
        apiStyle: "azure",
        azureApiVersion: config.azureApiVersion,
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        defaultModel: config.model,
        smallModel: config.smallModel ?? config.model,
        headers: config.headers,
        maxRetries: config.maxRetries,
        baseDelayMs: config.baseRetryDelayMs,
        maxDelayMs: config.maxRetryDelayMs,
        abortOnDelayMs: config.retryAbortOnDelayMs,
          streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      });
    case "copilot":
      return new CopilotProvider({
        githubToken: config.apiKey,
        defaultModel: config.model,
        smallModel: config.smallModel ?? config.model,
        maxRetries: config.maxRetries,
        baseDelayMs: config.baseRetryDelayMs,
        maxDelayMs: config.maxRetryDelayMs,
        abortOnDelayMs: config.retryAbortOnDelayMs,
          streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      });
    case "bedrock": {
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
          maxRetries: config.maxRetries,
          baseDelayMs: config.baseRetryDelayMs,
          maxDelayMs: config.maxRetryDelayMs,
          abortOnDelayMs: config.retryAbortOnDelayMs,
          streamIdleTimeoutMs: config.streamIdleTimeoutMs,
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
        maxRetries: config.maxRetries,
        baseDelayMs: config.baseRetryDelayMs,
        maxDelayMs: config.maxRetryDelayMs,
        abortOnDelayMs: config.retryAbortOnDelayMs,
          streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      });
    }
    case "gemini":
      return new GeminiProvider({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        defaultModel: config.model,
        smallModel: config.smallModel ?? config.model,
        headers: config.headers,
        maxRetries: config.maxRetries,
        baseDelayMs: config.baseRetryDelayMs,
        maxDelayMs: config.maxRetryDelayMs,
        abortOnDelayMs: config.retryAbortOnDelayMs,
          streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      });
    case "anthropic":
    default:
      return new AnthropicProvider({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        defaultModel: config.model,
        smallModel: config.smallModel ?? config.model,
        cacheTtl: config.promptCache?.ttl,
        headers: config.headers,
        maxRetries: config.maxRetries,
        baseDelayMs: config.baseRetryDelayMs,
        maxDelayMs: config.maxRetryDelayMs,
        abortOnDelayMs: config.retryAbortOnDelayMs,
          streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      });
  }
}

export function buildSmallProvider(config: CodepilotConfig) {
  const smallConfig = config.smallModel
    ? { ...config, model: config.smallModel }
    : config;
  return withProviderErrorTaxonomy(withProviderCapabilities(buildSingleProvider(smallConfig), smallConfig));
}