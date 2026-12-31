// Permission rules config schema: allow/deny rule definitions.

import { z } from "zod";

/** allow/ask/deny permission rule lists. */
export const PermissionRulesSchema = z
  .object({
    allow: z.array(z.string().min(1)).optional(),
    ask: z.array(z.string().min(1)).optional(),
    deny: z.array(z.string().min(1)).optional(),
    /** Policy for reads/writes OUTSIDE the working set (cwd + extra dirs +
     * sandbox roots + delivery roots). `ask` (default) prompts; `deny-write`
     * hard-denies writes only; `deny-read-write` denies reads AND writes. */
    workspaceBoundary: z.enum(["ask", "deny-write", "deny-read-write"]).optional(),
    /** Outside-workspace reads on file tools, shell read targets/cwd, and
     * harness_bridge cwd. Default `allow`; set `ask` to prompt for every
     * outside read. Independent of `workspaceBoundary` write policy. */
    workspaceBoundaryRead: z.enum(["allow", "ask"]).optional(),
    readOnlyPrograms: z.array(z.string().min(1)).optional(), // org read-only binaries joining the built-in table; deny still wins
    /** Extra directories treated as in-boundary in addition to cwd; UI
     * "Allow this directory" grants persist here. */
    additionalWorkingDirectories: z.array(z.string().min(1)).optional(),
    /** Network-tier tools (web_fetch / web_search): `ask` approves by domain
     * (pre-approved docs/registry hosts run; others prompt once with
     * once / this domain for the session / save to project); `full` restores
     * auto-allow. Unset → `full` only when `sandbox.network` is explicitly
     * full, else `ask`. */
    network: z.enum(["ask", "full"]).optional(),
    approval: z
      .object({
        sandbox: z.boolean().optional(),
        rules: z.boolean().optional(),
        network: z.boolean().optional(),
        plugin: z.boolean().optional(),
        mcp: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
