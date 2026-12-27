// OS-level sandbox policy schema (see sandbox.ts). Split from schema.ts under
// the size ratchet: the network object form carries the egress-proxy allowlist
// and the credential-injection rules for brokered hosts.

import { z } from "zod";

/** OS-level sandbox policy (see sandbox.ts). */
export const SandboxConfigSchema = z
  .object({
    mode: z.enum(["off", "workspace-write", "read-only"]).optional(),
    // Unset → "proxy" with an empty allowlist ("full" on Landlock); see
    // sandbox/policy.ts normalizeNetworkPolicy. Strings are mode shorthands.
    network: z
      .union([
        z.boolean(),
        z.enum(["off", "full", "proxy"]),
        z
          .object({
            mode: z.enum(["off", "full", "proxy"]),
            allow: z.array(z.string().min(1)).optional(),
            allowPorts: z.array(z.number().int().positive()).optional(),
            denyLog: z.boolean().optional(),
            allowLocal: z.boolean().optional(),
            inject: z
              .array(
                z
                  .object({
                    host: z.string().min(1),
                    env: z.string().min(1).optional(),
                    command: z.string().min(1).optional(),
                    header: z.string().min(1).optional(),
                    prefix: z.string().optional(),
                  })
                  .strict()
                  .refine((r) => (r.env ? 1 : 0) + (r.command ? 1 : 0) === 1, {
                    message: "exactly one of env or command",
                  })
                  .refine(
                    (r) =>
                      !new Set([
                        "connection",
                        "keep-alive",
                        "proxy-authorization",
                        "proxy-authenticate",
                        "te",
                        "trailer",
                        "transfer-encoding",
                        "upgrade",
                        "host",
                      ]).has((r.header ?? "authorization").toLowerCase()),
                    {
                      message: "hop-by-hop/framing headers cannot be injection targets",
                    },
                  ),
              )
              .optional(),
          })
          .strict(),
      ])
      .optional(),
    writablePaths: z.array(z.string().min(1)).optional(),
    // Extra read-only roots under the strict read model — for toolchains
    // outside the built-in system/toolchain allowlist (mounted read-only,
    // never writable; write access stays with writablePaths).
    readablePaths: z.array(z.string().min(1)).optional(),
    tmpWrite: z.enum(["private", "host", "off"]).optional(),
    strictReadModel: z.boolean().optional(),
    fallback: z.enum(["deny", "allow-unsandboxed"]).optional(),
    // Legacy switch equivalent to gitWrite:"protect" when true and
    // gitWrite:"allow-git-cli" when false. See types.ts SandboxConfig.protectGit.
    protectGit: z.boolean().optional(),
    // How `.git` is treated at the OS sandbox layer; wins over `protectGit`:
    // read-only carve-out / metadata-only / writable for git CLI / ask on write.
    gitWrite: z.enum(["protect", "protect-metadata", "allow-git-cli", "ask"]).optional(),
  })
  .strict();
