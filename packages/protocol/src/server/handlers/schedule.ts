import { addScheduledTask, listScheduledTasks, removeScheduledTask, updateScheduledTask } from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import type { ServerContext } from "../context.js";

export async function handleScheduleList(): Promise<{
  tasks: Awaited<ReturnType<typeof listScheduledTasks>>;
}> {
  return { tasks: await listScheduledTasks() };
}

export async function handleScheduleAdd(
  ctx: ServerContext,
  p: {
    title: string;
    prompt: string;
    cwd?: string | undefined;
    kind: "idle" | "once" | "daily" | "weekly" | "interval" | "cron";
    at?: string | undefined;
    daysOfWeek?: number[] | undefined;
    cron?: string | undefined;
    timezone?: string | undefined;
    runAt?: number | undefined;
    everyMinutes?: number | undefined;
    idleAfterMs?: number | undefined;
    delivery?: "new_session" | { sessionId: string } | undefined;
    paused?: boolean | undefined;
    endsAt?: number | undefined;
    model?: string | undefined;
    providerId?: string | undefined;
    agentMode?: "chat" | "plan" | "agent" | undefined;
  },
): Promise<{ task: Awaited<ReturnType<typeof addScheduledTask>> }> {
  return {
    task: await addScheduledTask({
      title: p.title,
      prompt: p.prompt,
      cwd: p.cwd || ctx.defaultCwd,
      kind: p.kind,
      at: p.at,
      daysOfWeek: p.daysOfWeek,
      cron: p.cron,
      timezone: p.timezone,
      runAt: p.runAt,
      everyMinutes: p.everyMinutes,
      idleAfterMs: p.idleAfterMs,
      delivery: p.delivery,
      paused: p.paused,
      endsAt: p.endsAt,
      model: p.model,
      providerId: p.providerId,
      agentMode: p.agentMode,
    }),
  };
}

export async function handleScheduleUpdate(p: {
  id?: string | undefined;
  title?: string | undefined;
  prompt?: string | undefined;
  cwd?: string | undefined;
  at?: string | undefined;
  daysOfWeek?: number[] | undefined;
  cron?: string | undefined;
  timezone?: string | undefined;
  runAt?: number | undefined;
  everyMinutes?: number | undefined;
  idleAfterMs?: number | undefined;
  delivery?: "new_session" | { sessionId: string } | undefined;
  paused?: boolean | undefined;
  endsAt?: number | undefined;
  model?: string | undefined;
  providerId?: string | undefined;
  agentMode?: "chat" | "plan" | "agent" | undefined;
  enabled?: boolean | undefined;
}): Promise<{
  task: NonNullable<Awaited<ReturnType<typeof updateScheduledTask>>>;
}> {
  if (!p?.id?.trim()) throw new RpcError(ErrorCode.InvalidParams, "id required");
  const id = p.id;
  const patch: Parameters<typeof updateScheduledTask>[1] = {};
  for (const [key, value] of Object.entries(p)) {
    if (key === "id" || value === undefined) continue;
    Object.assign(patch, { [key]: value });
  }
  const task = await updateScheduledTask(id, patch);
  if (!task) throw new RpcError(ErrorCode.InvalidParams, `unknown task: ${id}`);
  return { task };
}

export async function handleScheduleRemove(p: { id: string }): Promise<{ removed: boolean }> {
  return { removed: await removeScheduledTask(p.id) };
}
