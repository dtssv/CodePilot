// Gateway config schemas: protocol vocabulary, token definitions, and gateway config.

import { z } from "zod";
import type { GatewayConfig as GatewayConfigContract, GatewayToken as GatewayTokenContract } from "@codepilot/contracts/config.js";

/** Wire dialects the gateway accepts on its single endpoint. The dialect is a
 * property of each request body, never of the URL — one endpoint serves all
 * three (see docs/design/L-local-models-and-gateway.md, D13). */
export const GATEWAY_PROTOCOLS = ["openai-chat", "anthropic", "openai-responses"] as const;

export type GatewayProtocol = (typeof GATEWAY_PROTOCOLS)[number];

/** A gateway access token. The hash is what authentication compares. */
export const GatewayTokenSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1).optional(),
    /** `sha256:<hex>` of the plaintext token — what a request is checked against. */
    hash: z.string().min(1),
    /**
     * The plaintext, kept so the settings panel can re-copy a token after mint
     * time. `secretCrypto` encrypts it at rest (`cpenc:v1:` blob, file mode
     * 0600) exactly like a provider `apiKey` — plaintext never lands on disk.
     * Absent on pre-existing tokens; those must be re-minted.
     */
    token: z.string().min(1).optional(),
    /** Last 4 characters, so the UI can tell tokens apart. */
    hint: z.string().min(1).optional(),
    createdAt: z.string().min(1),
    /**
     * ISO instant after which the token is refused. Absent means the token
     * never expires — the default, so an existing config keeps working.
     */
    expiresAt: z.string()
      .refine((s) => !Number.isNaN(Date.parse(s)), "expiresAt must be an ISO timestamp")
      .optional(),
    revokedAt: z.string().optional(),
  })
  .strict();

export const GatewayConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    /** The single path that serves every dialect (default `/v1/gateway`). */
    endpoint: z.string().min(1).regex(/^\//, "endpoint must start with /").optional(),
    tokens: z.array(GatewayTokenSchema).optional(),
    /** Request-body ceiling; larger bodies are refused before parsing. */
    maxBodyBytes: z.number().int().positive().optional(),
    /** Whole-gateway fixed-window ceiling, shared by every model. */
    rateLimit: z
      .object({
        rpm: z.number().int().positive().max(100_000).optional(),
        tpm: z.number().int().positive().max(100_000_000).optional(),
      })
      .strict().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const ids = new Set<string>();
    for (const [i, token] of (val.tokens ?? []).entries()) {
      if (ids.has(token.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate token id ${token.id}`,
          path: ["tokens", i, "id"],
        });
      }
      ids.add(token.id);
    }
  });

export type { GatewayConfig, GatewayToken } from "@codepilot/contracts/config.js";

/** Compile-time conformance: the zod wire validation and the hand-written
 * contract must stay structurally identical in both directions — a drift in
 * either fails the build here, not at a distant consumer. */
type AssertMutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _gatewayTokenConformance: AssertMutual<z.infer<typeof GatewayTokenSchema>, GatewayTokenContract> = true;
const _gatewayConfigConformance: AssertMutual<z.infer<typeof GatewayConfigSchema>, GatewayConfigContract> = true;
void _gatewayTokenConformance;
void _gatewayConfigConformance;
