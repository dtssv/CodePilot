/**
 * `/connect` lists every vendor once, but a vendor may already have an endpoint
 * configured. These helpers decide which endpoint a template already owns, so
 * the list can mark it and the wizard can edit that endpoint in place instead
 * of appending a second copy.
 */
import type { ProviderTemplate } from "@codepilot/core";

export type ConnectFirstStep =
  | { kind: "copilot-auth" }
  | { kind: "base-url" }
  | { kind: "api-key" };

/** Which step the wizard opens after the user picks `template`. */
export function firstStepFor(template: ProviderTemplate): ConnectFirstStep {
  if (template.provider === "copilot") return { kind: "copilot-auth" };
  if (template.requiresBaseURL) return { kind: "base-url" };
  return { kind: "api-key" };
}

/** An endpoint already present in the providers map. */
export interface ConfiguredEndpoint {
  id: string;
  provider: string;
  baseURL?: string;
  /** Plain token, when this snapshot came from the local config. */
  apiKey?: string;
  /** A token exists but was redacted (remote `config/get` snapshot). */
  hasApiKey?: boolean;
  model?: string;
  models?: string[];
}

const trimSlash = (url: string): string => url.replace(/\/+$/, "");

/**
 * The endpoint this template already provisioned, if any. Custom templates are
 * exempt: each one is a gateway the user created, so picking them always adds a
 * new endpoint rather than editing an unrelated one.
 */
export function matchConfiguredEndpoint(
  template: ProviderTemplate,
  providers: Record<string, unknown> | undefined,
): ConfiguredEndpoint | undefined {
  if (template.requiresBaseURL) return undefined;
  for (const [id, raw] of Object.entries(providers ?? {})) {
    if (!raw || typeof raw !== "object") continue;
    const preset = raw as Record<string, unknown>;
    if (preset.provider !== template.provider) continue;
    const baseURL = typeof preset.baseURL === "string" ? preset.baseURL : undefined;
    // A built-in vendor has a fixed endpoint. A different one means the user
    // pointed this id at their own gateway — that is not this vendor.
    if (template.baseURL && (!baseURL || trimSlash(baseURL) !== trimSlash(template.baseURL))) {
      continue;
    }
    const models = Array.isArray(preset.models)
      ? preset.models.filter((m): m is string => typeof m === "string")
      : undefined;
    return {
      id,
      provider: template.provider,
      baseURL,
      apiKey: typeof preset.apiKey === "string" ? preset.apiKey : undefined,
      hasApiKey: preset.hasApiKey === true,
      model: typeof preset.model === "string" ? preset.model : undefined,
      models,
    };
  }
  return undefined;
}

/**
 * True when the token is readable, so an edit can rewrite the preset without
 * asking for a key again. A redacted snapshot knows a token exists but has to
 * collect a new one before it can save.
 */
export function hasStoredKey(endpoint: ConfiguredEndpoint | undefined): boolean {
  return typeof endpoint?.apiKey === "string" && endpoint.apiKey.trim() !== "";
}
