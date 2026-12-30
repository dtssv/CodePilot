// Input contracts for the task tool family:
// - taskInputSchema: common single/parallel dispatch + background control;
// - taskBatchInputSchema: deferred CSV batch orchestration;
// - taskTeamInputSchema: deferred role-based team orchestration.

import { z } from "zod";

const agentTypeField = z
  .string()
  .optional()
  .describe("explore (default) | plan | worker (shell+writes) | custom.");

const toolsNarrowField = z.array(z.string()).optional().describe("Narrow allowed tools (never widens).");

// Nested specs repeat top-level field names with the same meaning, so they
// carry no description of their own: the schema is re-sent on every request.
const nestedRunFields = {
  agent_type: z.string().optional(),
  tools: z.array(z.string()).optional(),
  model: z.string().optional(),
  maxSteps: z.number().int().positive().max(1000).optional(),
  output_schema: z.record(z.string(), z.unknown()).optional(),
  isolation: z.enum(["none", "worktree"]).optional(),
  context: z.enum(["fresh", "fork"]).optional(),
  fork_max_tokens: z.number().int().positive().optional(),
  omit_memory: z.boolean().optional(),
  continue_session_id: z.string().optional(),
};

const taskSpec = z.object({
  objective: z.string(),
  ...nestedRunFields,
});

const teamMemberSpec = z.object({
  role: z.enum(["leader", "worker", "specialist"]),
  objective: z.string().optional().describe("Leader assigns if omitted."),
  name: z.string().optional(),
  ...nestedRunFields,
});

const controlFields = {
  action: z
    .enum(["list", "wait", "interrupt", "steer"])
    .optional()
    .describe("Control: list | wait | interrupt | steer (wait/interrupt/steer need session_id; steer needs text)."),
  session_id: z.string().optional().describe("Target task/team id."),
  text: z.string().optional().describe("Steer message."),
};

export const taskInputSchema = z
  .object({
    ...controlFields,
    objective: z.string().optional().describe("Single task goal."),
    tasks: z.array(taskSpec).optional().describe("Parallel tasks (same run options)."),
    agent_type: agentTypeField,
    tools: toolsNarrowField,
    model: z.string().optional().describe("Model override."),
    maxSteps: z.number().int().positive().max(1000).optional().describe("Turn cap (default 40)."),
    output_schema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema for final answer."),
    isolation: z.enum(["none", "worktree"]).optional().describe("none (default) | worktree (git only)."),
    run: z.enum(["await", "background"]).optional().describe("await (default) | background."),
    context: z.enum(["fresh", "fork"]).optional().describe("fresh (default) | fork."),
    fork_max_tokens: z.number().int().positive().optional().describe("Fork token cap."),
    omit_memory: z.boolean().optional().describe("Omit memory."),
    continue_session_id: z.string().optional().describe("Resume sub-agent session."),
  })
  .strict(
    "Unknown field on `task`: check the field name; team/CSV orchestration uses deferred " +
      "`task_team`/`task_batch` (find them with code_mode `tools.search`).",
  )
  .superRefine((v, ctx) => {
    if (v.action === "wait" || v.action === "interrupt" || v.action === "steer") {
      if (!v.session_id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `action=${v.action} requires session_id`,
          path: ["session_id"],
        });
      }
      if (v.action === "steer" && !v.text) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "action=steer requires text",
          path: ["text"],
        });
      }
      return;
    }
    if (v.action === "list") return;
    const modes = [Boolean(v.objective), Boolean(v.tasks && v.tasks.length > 0)];
    if (modes.filter(Boolean).length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "provide exactly one of `objective` (single task) or `tasks` (parallel) — use deferred `task_team` / `task_batch` for team or CSV orchestration",
      });
    }
  })
  .refine((v) => !(v.context === "fork" && v.continue_session_id), {
    message: '`context: "fork"` and `continue_session_id` are mutually exclusive.',
  });

/** Deferred CSV batch mode: one sub-agent per data row. */
export const taskBatchInputSchema = z
  .object({
    csv: z.string().min(1).describe("CSV with header; one sub-agent per row."),
    csv_template: z.string().optional().describe('Row→objective template, e.g. "Review {path}".'),
    agent_type: agentTypeField,
    tools: toolsNarrowField,
    model: z.string().optional().describe("Model override."),
    maxSteps: z.number().int().positive().max(1000).optional().describe("Turn cap (default 40)."),
    output_schema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema for final answer."),
    isolation: z.enum(["none", "worktree"]).optional().describe("none | worktree."),
  })
  .strict("Unknown field on `task_batch`: check the field name; use `task` for single/parallel dispatch.");

/** Deferred team mode: role-based team on one objective with merged result. */
export const taskTeamInputSchema = z
  .object({
    objective: z.string().optional().describe("Shared team goal."),
    team: z.array(teamMemberSpec).min(1).describe("Team roster (leader | worker | specialist)."),
    merge_strategy: z.enum(["leader_summary", "voting", "concat"]).optional().describe("leader_summary | voting | concat."),
    team_isolation: z
      .enum(["per-member", "shared", "none"])
      .optional()
      .describe("per-member (default) | shared | none."),
    team_board: z.boolean().optional().describe("Seed board tasks for members."),
    run: z.enum(["await", "background"]).optional().describe("await | background."),
  })
  .strict("Unknown field on `task_team`: check the field name; use `task` for single/parallel dispatch.");

export type TaskInput = z.infer<typeof taskInputSchema>;
export type TaskBatchInput = z.infer<typeof taskBatchInputSchema>;
export type TaskTeamInput = z.infer<typeof taskTeamInputSchema>;
export type TaskExecutionInput = TaskInput &
  Partial<TaskBatchInput> &
  Partial<TaskTeamInput> & {
    /** Legacy team option accepted by direct runtime calls; prefer `team_isolation`. */
    shared_worktree?: boolean | undefined;
  };
