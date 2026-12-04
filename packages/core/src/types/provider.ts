/** The single source of truth for supported provider names. The type below is
 * derived from it, and both the config zod enum (`config.ts`) and the
 * protocol's advertised `capabilities.providers` (`server.ts`) consume this
 * same array so the three can never drift apart. */
export const PROVIDER_NAMES = [
  "anthropic",
  "openai",
  "copilot",
  "gemini",
  "azure",
  "bedrock",
] as const;

export type ProviderName = (typeof PROVIDER_NAMES)[number];

/** A backup provider tried when the primary fails transiently. */
export interface ProviderFallbackConfig {
  provider: ProviderName;
  baseURL?: string;
  apiKey?: string;
  model?: string;
}
