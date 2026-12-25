// Input contract for the task tool: single objective, parallel fan-out, csv
// batch, team mode, and the background control actions.

import { z } from "zod";

const agentTypeField = z
  .string()
  .optional()
  .describe(
    "explore (default: read_file/grep/glob/ls/web_*, no bash) | plan (same, read-only) | " +
      "worker (bash+writes) | custom. Need shell/mutate → worker.",
  );

const toolsNarrowField = z
  .array(z.string())
  .optional()
  .describe("Narrow the agent_type pool; out-of-pool names are ignored.");

// Nested specs repeat top-level field names with the same meaning, so they
// carry no description of their own: the schema is re-sent on every request.
const nestedRunFields = {
  agent_type: z.string().optional(),
  tools: z.array(z.string()).optional(),
  model: z.string().optional(),
  maxSteps: z.number().int().positive().max(1000).optional(),
};

const taskSpec = z.object({
  objective: z.string(),
  ...nestedRunFields,
  output_schema: z.record(z.string(), z.unknown()).optional(),
  isolation: z.enum(["none", "worktree"]).optional(),
});

/** One member of a team. */
const teamMemberSpec = z.object({
  role: z.enum(["leader", "worker", "specialist"]),
  objective: z.string().optional().describe("Leader may assign if omitted."),
  name: z.string().optional(),
  ...nestedRunFields,
});

export const taskInputSchema = z
  .object({
    action: z
      .enum(["list", "wait", "interrupt", "steer"])
      .optional()
      .describe(
        "Control a background sub-agent instead of dispatching one. wait/interrupt/steer need `session_id`; steer also needs `text`.",
      ),
    session_id: z
      .string()
      .optional()
      .describe("Target of `action`; a team id steers all its running members."),
    text: z
      .string()
      .optional()
      .describe("action=steer message, delivered at the next turn boundary."),
    objective: z.string().optional().describe("Single-task or team goal."),
    tasks: z.array(taskSpec).optional().describe("Parallel independent objectives. Fields mean the same as their top-level namesakes."),
    agent_type: agentTypeField,
    tools: toolsNarrowField,
    model: z.string().optional().describe("Model override."),
    maxSteps: z
      .number()
      .int()
      .positive()
      .max(1000)
      .optional()
      .describe("Turn cap (default 40 when omitted)."),
    output_schema: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("JSON Schema for a machine-readable final answer."),
    isolation: z.enum(["none", "worktree"]).optional().describe("none (default) | worktree (git only)."),
    run: z
      .enum(["await", "background"])
      .optional()
      .describe("await (default) | background: detach a task or team, then control it via `action`."),
    context: z
      .enum(["fresh", "fork"])
      .optional()
      .describe("fresh (default) | fork parent history. Not with continue_session_id."),
    fork_max_tokens: z.number().int().positive().optional().describe("Token cap on forked history."),
    omit_memory: z
      .boolean()
      .optional()
      .describe("Drop project/user memory (audit / clean-room)."),
    continue_session_id: z.string().optional().describe("Resume a prior sub-agent session_id (single-task)."),
    csv: z.string().optional().describe("CSV batch (header + rows); exclusive with objective/tasks."),
    csv_template: z.string().optional().describe('Row→objective template, e.g. "Review {path}".'),
    team: z.array(teamMemberSpec).optional().describe("Role-based team on one objective (vs independent tasks)."),
    merge_strategy: z
      .enum(["leader_summary", "voting", "concat"])
      .optional()
      .describe("How team conclusions merge."),
    shared_worktree: z.boolean().optional().describe("Legacy; use `team_isolation`."),
    team_isolation: z
      .enum(["per-member", "shared", "none"])
      .optional()
      .describe("per-member (default): private worktrees merged into one deliverable with structured conflicts. shared: one worktree, concurrent writes overwrite. none: edit the parent checkout."),
    team_board: z.boolean().optional().describe("Seed the shared task_board with one claimable task per member."),
  })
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
    const modes = [
      Boolean(v.objective) && !(v.team && v.team.length > 0),
      Boolean(v.tasks && v.tasks.length > 0),
      Boolean(v.csv),
      Boolean(v.team && v.team.length > 0),
    ];
    if (modes.filter(Boolean).length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "provide exactly one of `objective` (single task), `tasks` (fan-out), `csv` (batch), or `team` " +
          "(team mode, with `objective` as the shared goal) — or use action=list|wait|interrupt",
      });
    }
  })
  .refine((v) => !(v.context === "fork" && v.continue_session_id), {
    message: '`context: "fork"` and `continue_session_id` are mutually exclusive.',
  });
