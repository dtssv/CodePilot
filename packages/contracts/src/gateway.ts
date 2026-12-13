// Gateway connection profile: upstream tokens and the routing/failover
// policy for multiplexed provider access.

export interface GatewayToken {
  id: string;
  label?: string;
  /** `sha256:<hex>` of the plaintext token — what a request is checked against. */
  hash: string;
  /** The plaintext, kept so the settings panel can re-copy a token after mint
   * time; encrypted at rest exactly like a provider apiKey. Absent on
   * pre-existing tokens — those must be re-minted. */
  token?: string;
  /** Last 4 characters, so the UI can tell tokens apart. */
  hint?: string;
  createdAt: string;
  /** ISO instant after which the token is refused. Absent means never expires. */
  expiresAt?: string;
  revokedAt?: string;
}

/** Embedded gateway configuration: one endpoint serving every dialect, bearer
 * tokens, body ceiling and the shared fixed-window rate ceiling. */
export interface GatewayConfig {
  enabled?: boolean;
  /** The single path that serves every dialect (default `/v1/gateway`). */
  endpoint?: string;
  tokens?: GatewayToken[];
  /** Request-body ceiling; larger bodies are refused before parsing. */
  maxBodyBytes?: number;
  /** Whole-gateway fixed-window ceiling, shared by every model. */
  rateLimit?: {
    rpm?: number;
    tpm?: number;
  };
}
