// task_board: a shared task board for coordinating parallel sub-agents,
// one tool with an `action` selector. Ownership is stamped with the
// caller's session id (a claimed task can't be completed/annotated by
// another). Tasks may depend on other tasks (a claim is refused until every
// blocker is done) and declare write scopes (overlapping claims warn, so
// peers coordinate before editing the same paths). Mutations are atomic
// compare-and-set against the append-only JSONL log; read-only list/get for
// all. Backed by the project state dir; fully fail-soft.

import { z } from "zod";
import type { ToolDef } from "@codepilot/kernel/types.js";
import { TaskBoard, type TaskSnapshot } from "./taskBoard.js";

const schema = z.object({
  action: z
    .enum(["list", "get", "create", "claim", "release", "complete", "update", "reopen", "delete"])
    .describe(
      "list: all tasks; get: one task; create: add an open task (optional blocked_by/write_scopes); " +
        "claim: take an open task atomically (refused while a blocker is unfinished); " +
        "release: give up a task you claimed so a peer can take it; " +
        "complete: finish a task you own; update: add a progress note to a task you own; " +
        "reopen: send a done task back to open; delete: remove a task.",
    ),
  id: z.string().optional().describe("Task id (required for get/claim/release/complete/update/reopen/delete)."),
  title: z.string().optional().describe("Task title (required for create)."),
  detail: z.string().optional().describe("Optional longer description (create)."),
  blocked_by: z.array(z.string()).optional().describe("Task ids that must be done before this one can be claimed (create)."),
  write_scopes: z.array(z.string()).optional().describe('Path prefixes this task expects to write, e.g. ["src/auth/"]. Overlapping claims warn (create).'),
  result: z.string().optional().describe("Optional outcome summary (complete)."),
  note: z.string().optional().describe("Progress note (required for update)."),
});

function render(task: TaskSnapshot): string {
  const bits = [
    `${task.id} [${task.status}] ${task.title}`,
    task.owner ? `owner=${task.owner}` : null,
    task.blockedBy.length ? `blocked_by: ${task.blockedBy.join(", ")}` : null,
    task.writeScopes.length ? `write_scopes: ${task.writeScopes.join(", ")}` : null,
    task.detail ? `detail: ${task.detail}` : null,
    task.result ? `result: ${task.result}` : null,
    task.notes.length ? `notes:\n  - ${task.notes.join("\n  - ")}` : null,
  ].filter(Boolean);
  return bits.join("\n");
}

function withWarnings(content: string, warnings?: string[]): string {
  return warnings?.length ? `${content}\nwarning: ${warnings.join("\nwarning: ")}` : content;
}

const taskSnapshotSchema = z.object({
  id: z.string(),
  title: z.string(),
  detail: z.string().optional(),
  status: z.enum(["open", "claimed", "done"]),
  owner: z.string().optional(),
  result: z.string().optional(),
  notes: z.array(z.string()),
  blockedBy: z.array(z.string()),
  writeScopes: z.array(z.string()),
  createdAt: z.number(),
});

const outputSchema = z.object({
  tasks: z.array(taskSnapshotSchema).optional(),
  task: taskSnapshotSchema.optional(),
});

export const taskBoardTool: ToolDef<typeof schema> = {
  name: "task_board",
  description:
    "Shared task board for parallel sub-agents: create tasks (with dependencies and write scopes), " +
    "claim one atomically (single-owner, refused until its dependencies are done), release a claim you " +
    "cannot finish, complete or annotate tasks you own, and list/get tasks. Ownership is per sub-agent, " +
    "so a claimed task cannot be taken or finished by another. Persisted per project.",
  inputSchema: schema,
  outputSchema,
  // Mutations are gated by the write tier; read actions short-circuit below.
  permission: "write",
  permissionDomain: { kind: "content" },
  exposure: "deferred",
  interrupt: { behavior: "block" },
  async execute(input, ctx) {
    const dir = ctx.projectStateDir;
    if (!dir) {
      return {
        content: "task board unavailable: no project state dir",
        isError: true,
      };
    }
    const owner = ctx.sessionId ?? "unknown";
    const board = new TaskBoard(dir);
    const needId = () => ({
      content: `${input.action} requires \`id\``,
      isError: true,
    });

    try {
      switch (input.action) {
        case "list": {
          const tasks = await board.list();
          if (tasks.length === 0) {
            return {
              content: "task board is empty",
              structuredContent: { tasks: [] },
            };
          }
          return {
            content: tasks.map(render).join("\n\n"),
            structuredContent: { tasks },
          };
        }
        case "get": {
          if (!input.id) return needId();
          const task = await board.get(input.id);
          return task ? { content: render(task), structuredContent: { task } } : { content: `unknown task ${input.id}`, isError: true };
        }
        case "create": {
          if (!input.title) return { content: "create requires `title`", isError: true };
          const r = await board.create(input.title, input.detail, {
            ...(input.blocked_by?.length ? { blockedBy: input.blocked_by } : {}),
            ...(input.write_scopes?.length ? { writeScopes: input.write_scopes } : {}),
          });
          return {
            content: r.task ? `${r.reason}\n${render(r.task)}` : r.reason,
            isError: !r.ok,
          };
        }
        case "claim": {
          if (!input.id) return needId();
          const r = await board.claim(input.id, owner);
          return {
            content: withWarnings(r.reason, r.warnings),
            isError: !r.ok,
          };
        }
        case "release": {
          if (!input.id) return needId();
          const r = await board.release(input.id, owner);
          return { content: r.reason, isError: !r.ok };
        }
        case "complete": {
          if (!input.id) return needId();
          const r = await board.complete(input.id, owner, input.result);
          return { content: r.reason, isError: !r.ok };
        }
        case "update": {
          if (!input.id || !input.note) {
            return {
              content: "update requires `id` and `note`",
              isError: true,
            };
          }
          const r = await board.update(input.id, owner, input.note);
          return { content: r.reason, isError: !r.ok };
        }
        case "reopen": {
          if (!input.id) return needId();
          const r = await board.reopen(input.id);
          return { content: r.reason, isError: !r.ok };
        }
        case "delete": {
          if (!input.id) return needId();
          const r = await board.remove(input.id);
          return { content: r.reason, isError: !r.ok };
        }
      }
    } catch (err) {
      return {
        content: `task_board failed: ${(err as Error).message}`,
        isError: true,
      };
    }
    return { content: `unknown action ${input.action}`, isError: true };
  },
};
