// Provider-runtime ports needed by config composition. The implementations
// live in providers/; registering them here keeps config dependent only on
// the contract while the provider composition module points the port at the
// real credential machinery before public entry points use it.

import type { CodepilotConfig } from "../types.js";

export interface ProviderCatalogAuth {
  createBedrockSignedFetch(opts: { region: string; service?: string }): typeof fetch;
  resolveVertexAccessToken(explicit?: string): Promise<string>;
  isVertexAnthropicBaseURL(baseURL: string): boolean;
  isVertexGeminiBaseURL(baseURL: string): boolean;
  exchangeCopilotToken(githubToken: string): Promise<{ token: string }>;
  copilotBaseURL: string;
  copilotHeaders: Record<string, string>;
}

export type CredentialRefresher = <T extends CodepilotConfig>(config: T) => Promise<T>;

let catalogAuth: ProviderCatalogAuth | undefined;
let credentialRefresher: CredentialRefresher = async (config) => config;

export function registerProviderCatalogAuth(auth: ProviderCatalogAuth): void {
  catalogAuth = auth;
}

export function registerCredentialRefresher(refresh: CredentialRefresher): void {
  credentialRefresher = refresh;
}

export function providerCatalogAuth(): ProviderCatalogAuth {
  if (!catalogAuth) {
    throw new Error(
      "provider catalog auth is not registered; import the provider composition module before listing remote models",
    );
  }
  return catalogAuth;
}

export function refreshProviderCredentials<T extends CodepilotConfig>(config: T): Promise<T> {
  return credentialRefresher(config);
}
