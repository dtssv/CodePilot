// MCP server config schemas: stdio/remote server definitions.

import { z } from "zod";

export const McpServerConfigSchema = z.union([
  // stdio transport (default; `type` may be omitted for back-compat)
  z
    .object({
      type: z.enum(["stdio", ""]).optional(),
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      // Env allowlist (default false): stdio servers receive only the baseline (PATH,
      // HOME, locale, proxy, …) + `envPassthrough` + `env`; true inherits parent env.
      inheritEnv: z.boolean().optional(),
      envPassthrough: z.array(z.string().min(1)).optional(),
      sandbox: z.union([z.boolean(), z.object({ writablePaths: z.array(z.string().min(1)).optional() }).strict()]).optional(),
      disabled: z.boolean().optional(),
      timeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
      // "2026-07-28" speaks only the stateless revision; omitted auto-probes.
      protocol: z.literal("2026-07-28").optional(),
    })
    .strict(),
  // Streamable HTTP (2025-03-26) and SSE transports
  z
    .object({
      type: z.enum(["http", "sse"]),
      url: z.string().min(1),
      headers: z.record(z.string(), z.string()).optional(),
      // OAuth 2.1 (Authorization Code + PKCE) client fields. Optional: omitting
      // them leaves the transport on static headers / dynamic registration.
      oauthClientId: z.string().min(1).optional(),
      oauthClientSecret: z.string().min(1).optional(),
      oauthScopes: z.array(z.string().min(1)).optional(),
      oauthClientMetadataUrl: z.string().min(1).optional(),
      disabled: z.boolean().optional(),
      timeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
      protocol: z.literal("2026-07-28").optional(),
    })
    .strict(),
]);
