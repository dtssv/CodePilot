// Provider-runtime ports needed by config composition. The implementations
// live in providers/; registering them here keeps config dependent only on
// the contract while the provider composition module points the port at the
// real credential machinery before public entry points use it.

interface ProviderCatalogAuth {
  createBedrockSignedFetch(opts: { region: string; service?: string | undefined }): typeof fetch;
  resolveVertexAccessToken(explicit?: string): Promise<string>;
  isVertexAnthropicBaseURL(baseURL: string): boolean;
  isVertexGeminiBaseURL(baseURL: string): boolean;
  exchangeCopilotToken(githubToken: string): Promise<{ token: string }>;
  copilotBaseURL: string;
  copilotHeaders: Record<string, string>;
}

/** Narrow structural minimum for credential refresh: refreshers read and
 * rewrite preset apiKey fields inside the providers record. The contract
 * config type does not even declare `providers` (presets layer on top), so
 * constraining to it would overstate coupling and understate honesty — any
 * object carrying a providers record is refreshable. */
type CredentialRefreshShape = {
  providers?: Record<string, { apiKey?: string | undefined }> | undefined;
};

type CredentialRefresher = <T extends CredentialRefreshShape>(config: T) => Promise<T>;

let catalogAuth: ProviderCatalogAuth | undefined;
let credentialRefresher: CredentialRefresher = async <T extends CredentialRefreshShape>(config: T): Promise<T> => config;

export function registerProviderCatalogAuth(auth: ProviderCatalogAuth): void {
  catalogAuth = auth;
}

export function registerCredentialRefresher(refresh: CredentialRefresher): void {
  credentialRefresher = refresh;
}

export function providerCatalogAuth(): ProviderCatalogAuth {
  if (!catalogAuth) {
    throw new Error("provider catalog auth is not registered; import the provider composition module before listing remote models");
  }
  return catalogAuth;
}

export function refreshProviderCredentials<T extends CredentialRefreshShape>(config: T): Promise<T> {
  return credentialRefresher(config);
}
