// schedule: the model creates, inspects and controls scheduled tasks — one-off
// reminders, interval check-backs, cron jobs — instead of sleeping or polling
// inside this run. Tasks fire while a host process is alive; a fired prompt
// arrives as a follow-up in this session (default) or opens a fresh session.

import { z } from "zod";
import type { ToolDef } from "@codepilot/kernel/types.js";
import {
  addScheduledTask,
  listScheduledTasks,
  parseCron,
  removeScheduledTask,
  updateScheduledTask,
  type ScheduledTask,
} from "@codepilot/workspace/scheduledTasks.js";

/** Parse a duration string such as "90 seconds", "5 minutes", "2 hours",
 * "1 day", or composites ("1 hour 30 minutes") into milliseconds.
 * Returns null when nothing parses. */
export function parseDurationMs(input: string): number | null {
  const UNITS: Record<string, number> = {
    second: 1_000,
    minute: 60_000,
    hour: 3_600_000,
    day: 86_400_000,
    week: 604_800_000,
  };
  const rest = input.trim().toLowerCase();
  if (!rest) return null;
  let total = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(seconds?|minutes?|hours?|days?|weeks?|secs?|mins?|hrs?|s|m|h|d|w)\b/g;
  let m: RegExpExecArray | null;
  let _consumed = "";
  while ((m = re.exec(rest)) !== null) {
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return null;
    const unit = m[2]!.replace(/s$/, "").replace(/^sec$/, "second").replace(/^min$/, "minute").replace(/^hr$/, "hour");
    const base = unit === "s" ? "second" : unit === "m" ? "minute" : unit === "h" ? "hour" : unit === "d" ? "day" : unit === "w" ? "week" : unit;
    const mult = UNITS[base];
    if (!mult) return null;
    total += n * mult;
    matched = true;
    _consumed += m[0];
  }
  if (!matched) return null;
  // Reject when unparsed fragments remain (e.g. "in 10 minutes-ish").
  const residue = rest.replace(re, "").replace(/[,and\s]/g, "");
  if (residue.length > 0) return null;
  return total > 0 ? total : null;
}

/** Parse an `at` value: "HH:MM", an ISO datetime, or a duration ("in 10 minutes"
 * after the caller strips the leading "in "). Null when unrecognized. */
export function parseAtToRunAt(at: string, now: number): number | "hhmm" | null {
  const trimmed = at.trim();
  if (/^\d{1,2}:\d{2}$/.test(trimmed)) return "hhmm";
  const inMatch = /^in\s+(.+)$/i.exec(trimmed);
  if (inMatch) {
    const ms = parseDurationMs(inMatch[1]!);
    return ms === null ? null : now + ms;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) return parsed;
  const ms = parseDurationMs(trimmed);
  return ms === null ? null : now + ms;
}

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const schema = z.object({
  action: z.enum(["create", "list", "pause", "resume", "remove"]).describe("create a task, list existing ones, or pause/resume/remove one by id."),
  id: z.string().optional().describe("Task id (from list) for pause/resume/remove."),
  title: z.string().optional().describe("Short human label for the task."),
  prompt: z.string().optional().describe("The prompt the run receives. Write it self-contained: the future run sees only the target session's context."),
  kind: z
    .enum(["once", "daily", "weekly", "interval", "cron", "idle"])
    .optional()
    .describe("once (default), daily/weekly at a wall-clock time, interval every N, cron expression, or when the host is idle."),
  at: z.string().optional().describe('Wall-clock "HH:MM" (daily/weekly/once), an ISO datetime, or a relative time like "in 10 minutes" / "in 2 hours" (once).'),
  every: z.string().optional().describe('Interval as a duration, e.g. "30 minutes", "2 hours" (kind=interval).'),
  cron: z.string().optional().describe("Standard 5-field cron expression (kind=cron)."),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).optional().describe("Weekdays for kind=weekly (0 = Sunday … 6 = Saturday)."),
  timezone: z.string().optional().describe("IANA timezone (e.g. America/New_York); default host-local."),
  idleAfterMs: z.number().optional().describe("For kind=idle: idle milliseconds before firing."),
  shell_command: z
    .string()
    .optional()
    .describe(
      "Run this shell command in the project instead of prompting a session — for automations that need no " +
        "agent (nightly tests, backups, polling). Output tail is captured exactly. Mutually exclusive with prompt-driven delivery.",
    ),
  delivery: z
    .enum(["this_session", "new_session"])
    .optional()
    .describe("Where the run lands. Default this_session: the prompt follows up inside the calling conversation."),
  endsAt: z.string().optional().describe('Stop firing after this time: ISO datetime or duration like "in 7 days".'),
});

function describeTask(t: ScheduledTask): string {
  const bits = [`${t.id} — ${t.title} [${t.kind}${t.paused ? ", paused" : ""}${t.enabled ? "" : ", done"}]`];
  if (t.cron) bits.push(`cron "${t.cron}"`);
  if (t.at) bits.push(`at ${t.at}`);
  if (t.everyMinutes) bits.push(`every ${t.everyMinutes}m`);
  if (t.runAt) bits.push(`runAt ${new Date(t.runAt).toISOString()}`);
  if (t.timezone) bits.push(`tz ${t.timezone}`);
  if (typeof t.runCount === "number") bits.push(`runs ${t.runCount}`);
  if (t.lastStatus) bits.push(`last ${t.lastStatus}${t.lastError ? `: ${t.lastError}` : ""}`);
  if (t.shellCommand) bits.push("(shell)");
  const line = bits.join(" ");
  if (!t.lastOutput) return line;
  const excerpt = t.lastOutput.replace(/\s+/g, " ").trim().slice(0, 120);
  return `${line}\n    output: ${excerpt}${t.lastOutput.length > 120 ? "…" : ""}`;
}

export const scheduleTool: ToolDef<typeof schema> = {
  name: "schedule",
  exposure: "deferred",
  description:
    "Create or manage scheduled tasks (reminders, recurring checks, cron jobs, shell automations). " +
    "Use when the user asks you to schedule, remind, repeat, or check back on something — " +
    "instead of sleeping or polling within this run. Times accept durations " +
    '("in 10 minutes", "2 hours") or wall-clock/ISO values. Runs fire while a host process is alive.',
  inputSchema: schema,
  // Write tier: a created task causes future agent runs — a real side effect
  // the permission engine should gate once. Never replayed on resume.
  permission: "write",
  permissionDomain: { kind: "content" },
  checkPermissions(input) {
    const v = input as {
      action?: unknown | undefined;
      shell_command?: unknown | undefined;
    } | null;
    if (v?.action === "create" && typeof v.shell_command === "string" && v.shell_command.trim().length > 0) {
      return {
        decision: "ask",
        reason: "scheduled shell automation requires explicit approval",
        severity: "hard",
        policyDetail: "scheduled-shell-command",
      };
    }
    return undefined;
  },
  interrupt: { behavior: "block" },
  replay: "never",
  outputSchema: z
    .object({
      id: z.string(),
      action: z.enum(["create", "pause", "resume", "remove", "list"]),
      title: z.string().optional(),
    })
    .strict(),
  async execute(input, ctx) {
    if (input.action === "list") {
      const tasks = await listScheduledTasks();
      const mine = tasks;
      const now = new Date();
      const lines = [`Now: ${now.toISOString()} (host-local ${now.toString()})`, ...(mine.length === 0 ? ["No scheduled tasks."] : mine.map(describeTask))];
      return { content: lines.join("\n") };
    }

    if (input.action === "pause" || input.action === "resume" || input.action === "remove") {
      if (!input.id) return { content: `${input.action} requires id`, isError: true };
      const tasks = await listScheduledTasks();
      const task = tasks.find((t) => t.id === input.id);
      if (!task)
        return {
          content: `no scheduled task with id ${input.id}`,
          isError: true,
        };
      if (input.action === "remove") {
        await removeScheduledTask(input.id);
        return {
          content: `Removed ${input.id} (${task.title}).`,
          structuredContent: {
            id: input.id,
            action: "remove" as const,
            title: task.title,
          },
        };
      }
      await updateScheduledTask(input.id, { paused: input.action === "pause" });
      return {
        content: `${input.action === "pause" ? "Paused" : "Resumed"} ${input.id} (${task.title}).`,
        structuredContent: {
          id: input.id,
          action: input.action,
          title: task.title,
        },
      };
    }

    // create
    if (!input.title?.trim()) return { content: "create requires title", isError: true };
    const shell = input.shell_command?.trim();
    if (!input.prompt?.trim() && !shell)
      return {
        content: "create requires prompt or shell_command",
        isError: true,
      };
    if (shell && input.delivery === "this_session") {
      return {
        content: "shell_command tasks deliver nowhere — drop delivery",
        isError: true,
      };
    }
    const kind = input.kind ?? "once";
    if (input.timezone && !validTimezone(input.timezone)) {
      return { content: `unknown timezone: ${input.timezone}`, isError: true };
    }
    const now = Date.now();
    const task: Parameters<typeof addScheduledTask>[0] = {
      title: input.title.trim(),
      prompt: input.prompt ?? "",
      cwd: ctx.cwd,
      kind,
      timezone: input.timezone,
      delivery: input.delivery === "new_session" ? "new_session" : ctx.sessionId ? { sessionId: ctx.sessionId } : "new_session",
    };
    if (shell) task.shellCommand = shell;

    if (input.at) {
      const parsed = parseAtToRunAt(input.at, now);
      if (parsed === null) return { content: `unparseable time: ${input.at}`, isError: true };
      if (parsed === "hhmm") {
        task.at = input.at.trim();
      } else {
        if (kind !== "once")
          return {
            content: `ISO/relative times only apply to kind=once`,
            isError: true,
          };
        task.runAt = parsed;
      }
    }
    if (kind === "once" && !task.at && !task.runAt) {
      return {
        content: 'kind=once needs at ("HH:MM", ISO, or "in …")',
        isError: true,
      };
    }
    if ((kind === "daily" || kind === "weekly") && !task.at) {
      return { content: `kind=${kind} needs at as "HH:MM"`, isError: true };
    }
    if (kind === "weekly" && (!input.daysOfWeek || input.daysOfWeek.length === 0)) {
      return {
        content: "kind=weekly needs daysOfWeek (0 = Sunday … 6 = Saturday)",
        isError: true,
      };
    }
    if (input.daysOfWeek) task.daysOfWeek = input.daysOfWeek;
    if (kind === "interval") {
      if (!input.every)
        return {
          content: 'kind=interval needs every (e.g. "30 minutes")',
          isError: true,
        };
      const ms = parseDurationMs(input.every);
      if (ms === null)
        return {
          content: `unparseable duration: ${input.every}`,
          isError: true,
        };
      const minutes = ms / 60_000;
      if (minutes < 1) return { content: "interval must be at least 1 minute", isError: true };
      task.everyMinutes = minutes;
    }
    if (kind === "cron") {
      if (!input.cron) return { content: "kind=cron needs a cron expression", isError: true };
      if (!parseCron(input.cron))
        return {
          content: `malformed cron expression: ${input.cron}`,
          isError: true,
        };
      task.cron = input.cron;
    }
    if (kind === "idle") task.idleAfterMs = input.idleAfterMs ?? 10 * 60 * 1000;
    if (input.endsAt) {
      const end = parseAtToRunAt(input.endsAt, now);
      if (end === null || end === "hhmm") {
        return {
          content: `unparseable endsAt: ${input.endsAt} (use ISO or "in …")`,
          isError: true,
        };
      }
      task.endsAt = end;
    }

    const created = await addScheduledTask(task);
    const when = created.runAt
      ? `at ${new Date(created.runAt).toISOString()}`
      : created.at
        ? `at ${created.at}${created.timezone ? ` ${created.timezone}` : ""}`
        : created.cron
          ? `on cron "${created.cron}"`
          : created.everyMinutes
            ? `every ${created.everyMinutes} minutes`
            : "when idle";
    return {
      structuredContent: {
        id: created.id,
        action: "create" as const,
        title: created.title,
      },
      content:
        `Scheduled ${created.id} — ${created.title} (${when}).\n` +
        `Delivery: ${typeof created.delivery === "object" ? "this session" : "new session"}. ` +
        `It fires while a host process is alive; if none is running at the time, it fires on the next start.`,
    };
  },
};
