// `plan` tool: maintain the structured plan (`action: "update"`) or submit it
// for approval (`action: "done"`).

import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { PlanStep } from "@codepilot/contracts/blocks.js";
import type { ToolContext, ToolDef, ToolResult } from "@codepilot/toolkernel/types.js";

const stepSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  status: z.enum(["pending", "in_progress", "completed"]),
});

/**
 * `action` stays **required** in the JSON schema (so models are nudged to
 * send it). A preprocess fills `action: "update"` when omitted — legacy
 * `plan_update`-shaped calls `{ steps: [...] }` still validate. Do not use
 * Zod `.default()` here: zod-to-json-schema then drops `action` from
 * `required`, and models keep omitting it.
 */
const schema = z.preprocess(
  (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const o = { ...(raw as Record<string, unknown>) };
    if (o.action == null || o.action === "") o.action = "update";
    return o;
  },
  z
    .object({
      action: z
        .enum(["update", "done"])
        .describe(
          'Required. `"update"` replaces plan steps; `"done"` submits for approval.',
        ),
      steps: z
        .array(stepSchema)
        .optional()
        .describe("Replacement plan steps (required for action=update). Titles must be non-empty and unique."),
      explanation: z
        .string()
        .optional()
        .describe("Optional one-line reason for this plan update — shown to the user when the plan changes shape."),
      summary: z
        .string()
        .optional()
        .describe("One-paragraph summary when submitting for approval (action=done)."),
    })
    .superRefine((v, ctx) => {
      if (v.action === "update" && (!v.steps || v.steps.length === 0)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "action=update requires a non-empty `steps` array",
          path: ["steps"],
        });
      }
      // At most one in_progress unless parallel is explicitly allowed.
      if (v.action === "update" && v.steps) {
        const active = v.steps.filter((s) => s.status === "in_progress").length;
        if (active > 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `at most one step may be in_progress (got ${active})`,
            path: ["steps"],
          });
        }
        // Content validation: titles carry the list's
        // implicit identity — blank or duplicated titles are noise in the UI
        // and make step tracking ambiguous.
        const seen = new Set<string>();
        v.steps.forEach((step, i) => {
          const t = step.title.trim();
          if (t.length === 0) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `steps[${i}].title must be a non-empty string`,
              path: ["steps", i, "title"],
            });
          } else if (seen.has(t)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `steps[${i}].title duplicates ${JSON.stringify(t)}`,
              path: ["steps", i, "title"],
            });
          }
          seen.add(t);
        });
      }
    }),
);

export type PlanToolWiring = {
  writePlan?: (summary: string | undefined, steps: PlanStep[]) => Promise<string>;
  currentPlan?: () => PlanStep[] | undefined;
  /** Wired by the session — `done` only exits plan mode when this is `"plan"`. */
  currentMode?: () => "chat" | "plan" | "agent";
};

function executePlanUpdate(
  stepsIn: z.infer<typeof stepSchema>[],
  explanation?: string,
): ToolResult {
  const steps: PlanStep[] = stepsIn.map((s) => ({
    id: s.id ?? `step_${randomUUID().slice(0, 8)}`,
    title: s.title,
    status: s.status,
  }));
  // Counts-style confirmation instead of echoing the whole list back (the
  // model already knows what it sent; the echo is wasted tokens every update).
  const count = (st: PlanStep["status"]) => steps.filter((x) => x.status === st).length;
  const parts = [
    `${count("completed")}/${steps.length} completed`,
    ...(count("in_progress") ? [`${count("in_progress")} in progress`] : []),
    ...(count("pending") ? [`${count("pending")} pending`] : []),
  ];
  const active = steps.find((x) => x.status === "in_progress");
  return {
    content:
      `plan updated: ${parts.join(", ")}` +
      (active ? ` — ${JSON.stringify(active.title)}` : "") +
      (explanation?.trim() ? ` (${explanation.trim()})` : ""),
    blocks: [
      {
        type: "text",
        text: JSON.stringify({
          type: "plan",
          steps,
          ...(explanation?.trim() ? { explanation: explanation.trim() } : {}),
        }),
      },
    ],
  };
}

async function executePlanDone(
  input: { summary?: string },
  _ctx: ToolContext,
  wiring: PlanToolWiring,
): Promise<ToolResult> {
  const mode = wiring.currentMode?.();
  // `done` means "submit design and leave plan mode". In agent/chat it is a
  // common misuse ("task finished") — archive the plan file if possible, but
  // never emit exit_plan_mode / mode_request (that caused spurious
  // plan→agent notices while already executing).
  if (mode === "agent" || mode === "chat") {
    let planPath: string | undefined;
    if (wiring.writePlan && wiring.currentPlan) {
      try {
        planPath = await wiring.writePlan(input.summary, wiring.currentPlan() ?? []);
      } catch {
        /* best-effort */
      }
    }
    return {
      content:
        `plan action=done ignored for mode switch (already in ${mode} mode). ` +
        `Keep using plan action=update to mark steps completed; do not call done to "finish" a task.` +
        (planPath ? ` Snapshot written to ${planPath}.` : ""),
    };
  }

  // Approval already happened on the PermissionCard (Allow once / Always /
  // Deny). Deny never reaches execute. Emit exit_plan_mode so the session
  // switches to agent.
  let planPath: string | undefined;
  if (wiring.writePlan && wiring.currentPlan) {
    try {
      const steps = wiring.currentPlan() ?? [];
      planPath = await wiring.writePlan(input.summary, steps);
    } catch {
      /* best-effort — approval flow still works without the file */
    }
  }
  return {
    content: `plan approved — switching to agent mode to execute.${planPath ? ` Plan file: ${planPath}` : ""}`,
    blocks: [
      {
        type: "text",
        text: JSON.stringify({
          type: "exit_plan_mode",
          approved: true,
          summary: input.summary ?? "",
          planPath,
        }),
      },
    ],
  };
}

export type PlanTool = ToolDef<typeof schema> & PlanToolWiring;

export const planTool: PlanTool = {
  name: "plan",
  exposure: "direct",
  description:
    "Update or submit the structured plan. " +
    "Example update: `{ \"action\": \"update\", \"steps\": [{ \"title\": \"…\", \"status\": \"in_progress\" }] }`. " +
    "`action` is required (`update` | `done`) — never send `steps` alone. " +
    "When the plan changes shape (steps added/dropped/reordered), set `explanation` with the one-line reason. " +
    "`update` replaces the plan with `steps:[{id?, title, status}]` — pending|in_progress|completed; " +
    "at most one in_progress (enforced); when the user listed several bugs, one step per issue and " +
    "finish the in_progress step before the next; `completed` when the deliverable exists (file or " +
    "non-file outcome) and was verified if claimed; omit steps you are no longer doing. Titles name " +
    "path + check when useful. " +
    "`done` is ONLY for plan mode: submit the design (writes under plans/; user approves via the " +
    "permission card → agent). In agent/chat mode never call `done` to finish work — keep using " +
    "`update` until steps are completed. When/how to plan: system Planning section; `goal` is the " +
    "multi-round alternative.",
  inputSchema: schema,
  permission: "read",
  // update rewrites shared plan state and done ends plan mode through the
  // user channel — control mutations that must not overlap peers.
  concurrencySafe: () => false,
  async execute(input, ctx) {
    if (input.action === "update") {
      return executePlanUpdate(input.steps!, input.explanation);
    }
    return executePlanDone({ summary: input.summary }, ctx, this as PlanTool);
  },
};
