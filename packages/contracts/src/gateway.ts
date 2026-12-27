// Gateway connection profile: upstream tokens and the routing/failover
// policy for multiplexed provider access.

export interface GatewayToken {
  id: string;
  label?: string | undefined;
  /** `sha256:<hex>` of the plaintext token — what a request is checked against. */
  hash: string;
  /** The plaintext, kept so the settings panel can re-copy a token after mint
   * time; encrypted at rest exactly like a provider apiKey. Absent on
   * pre-existing tokens — those must be re-minted. */
  token?: string | undefined;
  /** Last 4 characters, so the UI can tell tokens apart. */
  hint?: string | undefined;
  createdAt: string;
  /** ISO instant after which the token is refused. Absent means never expires. */
  expiresAt?: string | undefined;
  revokedAt?: string | undefined;
}

/** Embedded gateway configuration: one endpoint serving every dialect, bearer
 * tokens, body ceiling and the shared fixed-window rate ceiling. */
export interface GatewayConfig {
  enabled?: boolean | undefined;
  /** The single path that serves every dialect (default `/v1/gateway`). */
  endpoint?: string | undefined;
  tokens?: GatewayToken[] | undefined;
  /** Request-body ceiling; larger bodies are refused before parsing. */
  maxBodyBytes?: number | undefined;
  /** Whole-gateway fixed-window ceiling, shared by every model. */
  rateLimit?:
    | {
        rpm?: number | undefined;
        tpm?: number | undefined;
      }
    | undefined;
}
