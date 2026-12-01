import type { ClientRpcHost } from "./clientTypes.js";

/** Token as the UI sees it. The hash never crosses the wire. */
export interface GatewayTokenInfo {
  id: string;
  label?: string;
  hint?: string;
  /**
   * Whether `revealGatewayToken` can return the plaintext. Tokens minted before
   * plaintext retention cannot be revealed and have to be re-minted.
   */
  hasPlaintext?: boolean;
  createdAt: string;
  /** ISO instant after which the gateway refuses the token; absent means never. */
  expiresAt?: string;
  revokedAt?: string;
}

/** A model the gateway serves, straight from the configured providers. */
export interface GatewayModelInfo {
  /** `providerId/model` — what a client puts in the request body. */
  id: string;
  providerId: string;
  providerLabel: string;
  model: string;
}

/**
 * The gateway has no route table: it serves exactly the models already
 * configured under `providers`, so this is a read-only view of that config
 * plus the on/off switch and the token list.
 */
export interface GatewayInfo {
  enabled: boolean;
  /** Path that serves every dialect. */
  endpoint: string;
  maxBodyBytes?: number;
  rateLimit?: { rpm?: number; tpm?: number };
  models: GatewayModelInfo[];
  tokens: GatewayTokenInfo[];
}

export interface GatewayStatsBucket {
  day: string;
  provider: string;
  model: string;
  requests: number;
  ok: number;
  failed: number;
  successRate: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
}

export interface GatewayStatsEndpoint {
  endpoint: string;
  requests: number;
  failed: number;
  successRate: number;
  totalTokens: number;
}

export interface GatewayStats {
  from: string;
  to: string;
  days: number;
  /** Every day in the window, ascending — no gaps to fill client-side. */
  dayList: string[];
  totals: {
    requests: number;
    ok: number;
    failed: number;
    successRate: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cacheHitRate: number;
  };
  buckets: GatewayStatsBucket[];
  endpoints: GatewayStatsEndpoint[];
}

export async function getGateway(host: ClientRpcHost): Promise<GatewayInfo> {
  return host.call("gateway/get", {});
}

/** Replace the whole `gateway` block. Token hashes are restored server-side. */
export async function setGateway(host: ClientRpcHost, gateway: GatewayInfo): Promise<GatewayInfo> {
  return host.call("gateway/set", { gateway });
}

/** Mint a token. The plaintext comes back exactly once. `expiresInDays` of 0 or
 * absent means the token never expires — the default. */
export async function createGatewayToken(
  host: ClientRpcHost,
  label?: string,
  expiresInDays?: number,
): Promise<{ token: string; id: string; hint: string; gateway: GatewayInfo }> {
  return host.call("gateway/tokenCreate", { label, expiresInDays });
}

/**
 * Read back one token's plaintext so the panel can show and copy it at any
 * time. Host-only: the method is not in the remote-grant allowlist.
 */
export async function revealGatewayToken(
  host: ClientRpcHost,
  id: string,
): Promise<{ id: string; token: string; hint?: string }> {
  return host.call("gateway/tokenReveal", { id });
}

export async function revokeGatewayToken(host: ClientRpcHost, id: string): Promise<GatewayInfo> {
  return host.call("gateway/tokenRevoke", { id });
}

/** Usage roll-up for the last `days` calendar days (clamped to 30). */
export async function getGatewayStats(host: ClientRpcHost, days: number): Promise<GatewayStats> {
  return host.call("gateway/stats", { days });
}
