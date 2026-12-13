// Input contract for the task tool: single objective, parallel fan-out, csv
// batch, team mode, and the background control actions. Extracted from task.ts
// (move-only split) so the dispatch logic file stays under its size ratchet.

import { z } from "zod";

/** Shared agent_type field — keep one copy (not 3× in nested specs). */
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
  .describe(
    "Narrow the agent_type pool only. Out-of-pool names are ignored (not an error); " +
      "explore/plan never gain bash via this list.",
  );

const taskSpec = z.object({
  objective: z.string().describe("Self-contained objective."),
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
  isolation: z.enum(["none", "worktree"]).optional().describe("none (default) | worktree."),
});

/** One member of a team. */
const teamMemberSpec = z.object({
  role: z.enum(["leader", "worker", "specialist"]).describe("leader | worker | specialist."),
  objective: z.string().optional().describe("Member objective; leader may assign if omitted."),
  name: z.string().optional().describe("Display name."),
  agent_type: agentTypeField,
  tools: toolsNarrowField,
  model: z.string().optional().describe("Model override."),
  maxSteps: z.number().int().positive().max(1000).optional(),
});

export const taskInputSchema = z
  .object({
    action: z
      .enum(["list", "wait", "interrupt", "steer"])
      .optional()
      .describe(
        "Background-subagent control (no spawn): list | wait | interrupt | steer. " +
          "Requires `session_id` for wait/interrupt/steer; steer also requires `text`. Omit to dispatch a sub-agent.",
      ),
    session_id: z
      .string()
      .optional()
      .describe("Background sub-agent id for action=wait|interrupt|steer."),
    text: z
      .string()
      .optional()
      .describe("Message text for action=steer: delivered into the running sub-agent's transcript at its next turn boundary. Steering a team id broadcasts to all its running members."),
    objective: z.string().optional().describe("Single-task or team goal."),
    tasks: z.array(taskSpec).optional().describe("Parallel independent objectives (fan-out)."),
    agent_type: agentTypeField,
    tools: toolsNarrowField,
    model: z.string().optional().describe("Model override (single-task)."),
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
      .describe("JSON Schema for the final answer (single-task)."),
    isolation: z.enum(["none", "worktree"]).optional().describe("none (default) | worktree (git only — not tools)."),
    run: z
      .enum(["await", "background"])
      .optional()
      .describe("await (default) | background: detach a single task or a whole team (then list/wait/interrupt/steer via action)."),
    context: z
      .enum(["fresh", "fork"])
      .optional()
      .describe("fresh (default) | fork parent history. Not with continue_session_id."),
    fork_max_tokens: z.number().int().positive().optional().describe("Token cap on forked history."),
    omit_memory: z
      .boolean()
      .optional()
      .describe("omit_memory: true — drop project/user memory (audit / clean-room / ignore prior notes)."),
    continue_session_id: z.string().optional().describe("Resume a prior sub-agent session_id (single-task)."),
    csv: z.string().optional().describe("CSV batch (header + rows); exclusive with objective/tasks."),
    csv_template: z.string().optional().describe('Row→objective template, e.g. "Review {path}".'),
    team: z.array(teamMemberSpec).optional().describe("Role-based team on one objective (vs independent tasks)."),
    merge_strategy: z
      .enum(["leader_summary", "voting", "concat"])
      .optional()
      .describe("How team conclusions merge."),
    shared_worktree: z.boolean().optional().describe("Legacy team isolation flag: true = one shared worktree, false = edit the parent checkout. Prefer `isolation`; when neither is set the default is per-member worktrees."),
    team_isolation: z
      .enum(["per-member", "shared", "none"])
      .optional()
      .describe("Team filesystem isolation. per-member (default): each member edits a private git worktree, writes can never overwrite each other, and file changes merge into one deliverable with structured conflicts. shared: one shared worktree (members see each other mid-run but concurrent writes overwrite). none: edit the parent checkout directly (riskiest)."),
    team_board: z.boolean().optional().describe("Seed the shared task_board with one open task per member; members claim/update/complete their own task as they run (atomic claims, dependency-aware)."),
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
