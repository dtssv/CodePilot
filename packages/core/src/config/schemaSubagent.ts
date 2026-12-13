// Sub-agent (`task` tool) scale knobs for the root config schema, kept as a
// spread so schema.ts stays under its size ratchet. Defaults live in tools/task.ts.

import { z } from "zod";

export const subagentConfigFields = {
  // subagentTimeoutMs: per-sub-agent wall-clock budget (ms); unset = none.
  subagentTimeoutMs: z.number().int().positive().max(86_400_000).optional(),
  // subagentMaxDepth: nesting depth (default 3). 1 disables grandchildren.
  subagentMaxDepth: z.number().int().min(1).max(10).optional(),
  // subagentMaxThreads: concurrent sub-agents (default 6) — the main brake.
  subagentMaxThreads: z.number().int().min(1).max(64).optional(),
  // subagentMaxTotal: cumulative spawn cap for the whole run (default 200).
  subagentMaxTotal: z.number().int().min(1).max(100_000).optional(),
  // subagentMaxCostUSD: per-run cost ceiling (USD) for one sub-agent, enforced
  // at usage granularity — the run aborts at the next checkpoint once spent
  // cost crosses it. Unset = unlimited. Best-effort for unpriced models.
  subagentMaxCostUSD: z.number().positive().max(10_000).optional(),
  // subagentTreeMaxCostUSD: tree-wide cost ceiling shared across every
  // in-process sub-agent run in the delegation tree. Enforcement is
  // in-process only — detached children keep their per-run ceiling.
  subagentTreeMaxCostUSD: z.number().positive().max(100_000).optional(),
  // subagentPermissions: whether a built-in sub-agent shares the parent's
  // live PermissionEngine ("inherit", default) or gets a fresh independent
  // one ("independent") so a mid-session parent grant doesn't widen it.
  // Custom agents with their own permissionMode are always independent.
  subagentPermissions: z.enum(["inherit", "independent"]).optional(),
} as const;
