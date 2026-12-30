// task: dispatch sub-tasks to sub-agents. Supports a single objective or a
// parallel fan-out (`tasks: [...]`), plus named agent types that control the
// tool surface ("explore"/"plan" = read-only, "worker" = read+write). A sub-agent
// returns only its final conclusion; `context: "fork"` seeds it with the
// parent's history. Single-task mode can run in the background.

import { randomUUID } from "node:crypto";
import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import {
  emitParentUsage,
  parseCsv,
  type SubagentRunResult,
  type SubagentRunner,
  type SubagentRunSpec,
  DEFAULT_SUBAGENT_MAX_DEPTH,
  delegationDepthRefusal,
} from "./subagentPrimitives.js";
import { SubagentAdmission } from "./subagentAdmission.js";
import { createCancelTree } from "@codepilot/kernel/cancelTree.js";

export {
  AGENT_TYPES,
  emitParentUsage,
  ISOLATION_MODES,
  linkAbortSignal,
  parseCsv,
  Semaphore,
  SUBAGENT_CANCEL_GRACE_MS,
  SubagentTimeoutError,
  withSubagentTimeout,
} from "./subagentPrimitives.js";
export type {
  AgentType,
  Isolation,
  SubagentRunResult,
  SubagentRunner,
  SubagentRunSpec,
} from "./subagentPrimitives.js";

import type { z } from "zod";
import type { ToolContext, ToolDef, ToolResult } from "@codepilot/kernel/types.js";
import { isTransientError } from "@codepilot/providers/transientError.js";
import { BackgroundSubagentRegistry } from "./subagentJobs.js";
import {
  taskBatchInputSchema,
  taskInputSchema,
  taskTeamInputSchema,
  type TaskExecutionInput,
} from "@codepilot/tools/taskSchema.js";
import { spillHeadTail } from "@codepilot/kernel/spill.js";

export interface TaskToolWiring {
  runner?: SubagentRunner | undefined;
  /** Max sub-agent nesting depth (default 3). Set by the session. */
  maxDepth?: number | undefined;
  /** Max concurrently-running sub-agents (default 6). Set by the session.
   * The admission semaphore enforces this across all task calls. */
  maxThreads?: number | undefined;
  /** Max total sub-agents a session may spawn across the whole run (default
   * 200). Guards against runaway累计 fan-out even when depth/concurrency are
   * within bounds. Enforced by the shared admission lease. */
  maxTotal?: number | undefined;
  /** Optional per-sub-agent wall-clock budget in milliseconds. When set, a
   * sub-agent that runs longer is aborted and its permit released so the rest
   * of the fan-out proceeds. Unset (default) means no timeout. */
  subagentTimeoutMs?: number | undefined;
  /** Shared spawn gate for task, team, code mode, and detached dispatch. */
  admission?: SubagentAdmission | undefined;
  /** Session-global monotonic counter so every dispatched sub-agent gets a
   * unique display sequence (`#3`), unlike the per-fan-out `index`. */
  _runSeq?: number | undefined;
  /** Shared monotonic counter across task/task_batch/task_team in one session. */
  runSeqState?: { value?: number | undefined } | undefined;
  /** Per-session registry of background sub-agents (`run: "background"`). Set by
   * the session; also read by the `subagent_list`/`wait`/`interrupt` control
   * tools. Absent → background dispatch is unavailable (falls back to await). */
  backgroundRegistry?: BackgroundSubagentRegistry | undefined;
  /** Present when detached (child-process) background execution is enabled:
   * everything the spec serializer needs that the task tool does not itself
   * hold. Wired by the session composition root. */
  detachedContext?: import("./taskDetached.js").DetachedContext | undefined;
}

export type TaskTool = ToolDef & TaskToolWiring;

function makeTaskTool<S extends z.ZodTypeAny>(opts: {
  name: string;
  exposure: "direct" | "deferred";
  description: string;
  inputSchema: S;
}): ToolDef<S> & TaskToolWiring {
  return {
    ...opts,
    // Dispatching is not itself an action: each tool a sub-agent calls goes
    // through the parent's permission engine and prompts (see subagent.ts).
    permission: "read",
    permissionDomain: { kind: "content" },
    // The permission tier is read because dispatch itself writes no files, but
    // the side effect is spawning a sub-agent tree whose members perform
    // arbitrary work. After a crash mid-dispatch, blindly re-issuing duplicates
    // all of it — recovery must inspect the durable sub-agent transcript first.
    replay: "never",
    interrupt: { behavior: "cancel", termination: "terminating", graceMs: 2_000 },
    async execute(rawInput, ctx) {
      return executeTask(this as unknown as TaskTool, rawInput as TaskExecutionInput, ctx);
    },
  } as ToolDef<S> & TaskToolWiring;
}

export const taskTool = makeTaskTool({
  name: "task",
  exposure: "direct",
  description:
    "Delegate to a sub-agent; only its final conclusion returns. " +
    "Use for broad search, parallel work, or when asked for a subagent; not single-read/one-file fixes. " +
    "Brief with zero chat context: paths/lines, ruled-out options, acceptance bar; never delegate synthesis. " +
    "Use `objective` for one or `tasks` for parallel (CSV/team via deferred `task_batch`/`task_team`, discovered with code_mode `tools.search`). " +
    "Background control: `action: list|wait|interrupt|steer` (+ `session_id`; steer + `text`). " +
    "`agent_type`: explore | plan | worker; `tools` narrows only (cannot grant parent-only tools). " +
    "Options: isolation=worktree (git only), context=fresh|fork (`fork_max_tokens`), omit_memory: true, run=background, continue_session_id.",
  inputSchema: taskInputSchema,
});

export const taskBatchTool = makeTaskTool({
  name: "task_batch",
  exposure: "deferred",
  description: "Run one sub-agent per CSV row (`csv` header + rows; optional `csv_template` with {column}); returns per-row results. Use `task` for simple dispatch.",
  inputSchema: taskBatchInputSchema,
});

export const taskTeamTool = makeTaskTool({
  name: "task_team",
  exposure: "deferred",
  description:
    "Run a role-based team (leader | worker | specialist) toward one `objective`, returning the merged result. " +
    "Supports `merge_strategy`, `team_isolation`, `team_board`, `run: background`. Use `task`/`task_batch` for simple or CSV dispatch.",
  inputSchema: taskTeamInputSchema,
});

type TaskInput = TaskExecutionInput;

function nextRunSeq(tool: TaskTool): number {
  if (tool.runSeqState) return (tool.runSeqState.value = (tool.runSeqState.value ?? 0) + 1);
  return (tool._runSeq = (tool._runSeq ?? 0) + 1);
}

async function executeTask(tool: TaskTool, input: TaskInput, ctx: ToolContext): Promise<ToolResult> {
  if (input.action === "list" || input.action === "wait" || input.action === "interrupt" || input.action === "steer") {
    return executeTaskControl(tool, input);
  }

  if (!tool.runner) {
    return {
      content: "subagent runner not configured for this session",
      isError: true,
    };
  }
  // Recursion guard: refuse to spawn beyond the max nesting depth. The
  // top-level call is depth 0; a sub-agent calling task is depth 1, etc.
  // Default max 3 (coordinator → orchestrator → worker), configurable via the
  // runner's `maxDepth` option (set on the factory).
  const currentDepth = ctx.subagentDepth ?? 0;
  const admission = ensureAdmission(tool);
  const depthRefusal = delegationDepthRefusal(currentDepth, tool.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH, "spawning a sub-agent");
  if (depthRefusal) {
    return { content: depthRefusal, isError: true };
  }
  // `context: "fork"` inherits the parent conversation; `continue_session_id`
  // resumes a sub-agent that already has its own — they can't both apply.
  if (input.context === "fork" && input.continue_session_id) {
    return {
      content:
        'Refused: `context: "fork"` and `continue_session_id` are mutually ' +
        "exclusive. Fork to seed a new sub-agent with this conversation, or " +
        "continue an existing one — not both.",
      isError: true,
    };
  }
  const sem = admission.semaphore;

  // Background dispatch (single-task mode): launch detached, return a handle
  // immediately, deliver a one-time completion summary later. Fan-out/team/csv
  // always await. A permit + spawn slot are held for the run's real lifetime
  // and released on settle.
  if (input.run === "background" && input.objective && !(input.team && input.team.length > 0) && !input.tasks && !input.csv) {
    return executeBackgroundTask(tool, input, ctx, admission, sem, currentDepth);
  }

  // Team mode: one goal, several roles, merged result. See ../teams.ts.
  if (input.team && input.team.length > 0) {
    return executeTeamMode(tool, input, ctx, admission, sem, currentDepth);
  }
  const specs = buildRunSpecs(input, ctx, currentDepth);
  return executeFanout(tool, ctx, admission, sem, currentDepth, specs);
}

async function executeTaskControl(tool: TaskTool, input: TaskInput): Promise<ToolResult> {
  const { executeSubagentList, executeSubagentWait, executeSubagentInterrupt, executeSubagentSteer } = await import("./subagentControl.js");
  const reg = tool.backgroundRegistry;
  if (!reg) {
    return {
      content: "background sub-agent registry is not available in this session",
      isError: true,
    };
  }
  if (input.action === "list") return executeSubagentList(reg);
  if (input.action === "wait") return executeSubagentWait(reg, input.session_id!);
  if (input.action === "steer") return executeSubagentSteer(reg, input.session_id!, input.text!);
  return executeSubagentInterrupt(reg, input.session_id!);
}

async function executeBackgroundTask(
  tool: TaskTool,
  input: TaskInput,
  ctx: ToolContext,
  admission: SubagentAdmission,
  sem: SubagentAdmission["semaphore"],
  currentDepth: number,
): Promise<ToolResult> {
  const registry = tool.backgroundRegistry;
  if (!registry) {
    return {
      content: "Background dispatch is not available in this context; run the task " + 'normally (omit `run: "background"`).',
      isError: true,
    };
  }
  const detachedAdmit = admission.admit({
    via: tool.detachedContext?.enabled ? "detached" : "task",
    count: 1,
    depth: currentDepth,
    atomic: true,
    signal: ctx.signal,
  });
  if (!detachedAdmit.ok) {
    return { content: detachedAdmit.reason, isError: true };
  }
  const runSeq = nextRunSeq(tool);
  const ownerId = input.continue_session_id ?? `sub_${randomUUID()}`;
  // Abort wire for `subagent_interrupt`. Independent of the parent turn's
  // signal: a background job outlives the turn that dispatched it.
  const controller = new AbortController();
  const mailbox: import("./subagentJobs.js").SubagentMailbox = { items: [] };
  const progress = (extra: {
    state?: "running" | "ok" | "failed" | "interrupted" | undefined;
    event?: Event | undefined;
    summary?: string | undefined;
    steps?: number | undefined;
    usage?: UsageInfo | undefined;
    agentType?: string | undefined;
    model?: string | undefined;
  }): void => {
    if (!ctx.emitEvent || !ctx.toolCallId) return;
    void Promise.resolve(
      ctx.emitEvent({
        type: "subagent",
        parentToolCallId: ctx.toolCallId,
        index: 0,
        objective: input.objective!,
        sessionId: ownerId,
        runSeq,
        background: true,
        ts: Date.now(),
        ...extra,
      }),
    ).catch(() => {});
  };
  progress({ state: "running" });
  const spec: SubagentRunSpec = {
    objective: input.objective!,
    cwd: ctx.cwd,
    agentType: input.agent_type,
    tools: input.tools,
    model: input.model,
    maxSteps: input.maxSteps,
    depth: currentDepth + 1,
    outputSchema: input.output_schema,
    isolation: input.isolation,
    resumeSessionId: input.continue_session_id,
    context: input.context,
    forkMaxTokens: input.fork_max_tokens,
    omitMemory: input.omit_memory,
    ownerId,
    signal: controller.signal,
    mailbox,
  };
  if (tool.detachedContext?.enabled) {
    const { dispatchDetachedSubagent } = await import("./taskDetached.js");
    const result = await dispatchDetachedSubagent({
      dc: tool.detachedContext,
      ctx,
      input,
      ownerId,
      runSeq,
      currentDepth,
      controller,
      mailbox,
      progress,
      sem,
      timeoutMs: tool.subagentTimeoutMs,
      registry,
    });
    if (result) {
      if (registry.get(ownerId)) {
        void registry.wait(ownerId).finally(() => detachedAdmit.lease.release());
      } else {
        detachedAdmit.lease.release();
      }
      return result;
    }
  }
  // Detached run: hold a permit for its real lifetime (not the parent turn),
  // release the spawn slot + permit on settle, and relay progress events.
  const done = sem
    .withPermit(
      () =>
        tool.runner!.run({
          ...spec,
          parentSpan: ctx.span,
          onLiveEvent: (event) => progress({ event }),
        }),
      {
        signal: controller.signal,
        timeoutMs: tool.subagentTimeoutMs,
        onTimeout: () => controller.abort(),
      },
    )
    .then(async (r) => {
      await Promise.resolve(
        progress({
          state: controller.signal.aborted ? "interrupted" : r.ok ? "ok" : "failed",
          summary: r.conclusion,
          steps: r.steps,
          usage: r.usage,
          agentType: r.agentType,
          model: r.model,
        }),
      ).catch(() => undefined);
      await emitParentUsage(ctx.emitEvent, r.usage, {
        kind: "subagent",
        parentToolCallId: ctx.toolCallId,
        subagentSessionId: r.sessionId ?? ownerId,
        ...(r.agentType ? { agentType: r.agentType } : {}),
        ...(r.model ? { model: r.model } : {}),
      });
      return r;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      progress({ state: controller.signal.aborted ? "interrupted" : "failed" });
      return { conclusion: msg, steps: 0, ok: false as const };
    });
  registry.register({
    sessionId: ownerId,
    objective: input.objective!,
    runSeq,
    controller,
    done,
    mailbox,
  });
  void done.finally(() => detachedAdmit.lease.release());
  return {
    content:
      `Background sub-agent started.\n\n` +
      `session_id: ${ownerId}\nstatus: running\n\n` +
      `It runs independently; you will get a one-time completion summary when ` +
      `it finishes. Use task({ action: "list" }) to check, ` +
      `task({ action: "wait", session_id }) to block, or ` +
      `task({ action: "interrupt", session_id }) to stop it.`,
  };
}

async function executeTeamMode(
  tool: TaskTool,
  input: TaskInput,
  ctx: ToolContext,
  admission: SubagentAdmission,
  sem: SubagentAdmission["semaphore"],
  currentDepth: number,
): Promise<ToolResult> {
  // A team dispatches its members (plus at most an internal leader/merger,
  // which are bounded and not user-controlled); the members are the fan-out
  // that the cap exists to bound, so count the roster against maxTotal.
  const teamAdmit = admission.admit({
    via: "team",
    count: input.team!.length,
    depth: currentDepth,
    atomic: true,
    signal: ctx.signal,
  });
  if (!teamAdmit.ok) {
    return { content: teamAdmit.reason, isError: true };
  }
  const { runTeam, renderTeamResult } = await import("./teams.js");
  // Backgrounded team: the whole orchestration detaches under its own
  // abort wire. Members register individually as they launch (quiet — the
  // merged team entry delivers the parent-facing completion), so list /
  // wait / steer / interrupt work uniformly per member while the team id
  // tracks the merged result.
  if (input.run === "background") {
    const registry = tool.backgroundRegistry;
    if (!registry) {
      teamAdmit.lease.release();
      return {
        content: "Background dispatch is not available in this context; run the team " + 'normally (omit `run: "background"`).',
        isError: true,
      };
    }
    const teamController = new AbortController();
    const teamId = `team_${randomUUID()}`;
    const teamRunSeq = nextRunSeq(tool);
    if (tool.detachedContext?.enabled) {
      const { dispatchDetachedTeam } = await import("./taskDetached.js");
      const detached = await dispatchDetachedTeam({
        dc: tool.detachedContext,
        ctx,
        input: {
          objective: input.objective,
          team: input.team!,
          merge_strategy: input.merge_strategy,
          shared_worktree: input.shared_worktree,
          team_isolation: input.team_isolation,
          team_board: input.team_board,
        },
        teamId,
        runSeq: teamRunSeq,
        currentDepth,
        controller: teamController,
        sem,
        timeoutMs: tool.subagentTimeoutMs,
        registry,
      });
      if (detached) {
        if (registry.get(teamId)) {
          void registry.wait(teamId).finally(() => teamAdmit.lease.release());
        } else {
          teamAdmit.lease.release();
        }
        return detached;
      }
    }
    // Members acquire their own permits inside runTeam; the orchestration
    // itself is a cheap await and must NOT hold one — a team-sized roster
    // plus a held permit could deadlock the pool. The spawn-cap reservation
    // is cumulative accounting and is not returned on settle.
    // Team-level steer: the team has no single transcript, so a steer on
    // the team id broadcasts into every live member's mailbox — the same
    // semantic the detached child applies through its file lane.
    const { createTeamSteerBroadcast } = await import("./teamSteer.js");
    const broadcast = createTeamSteerBroadcast();
    const done = (async (): Promise<SubagentRunResult> => {
      const result = await runTeam(
        {
          objective: input.objective,
          members: input.team!,
          merge_strategy: input.merge_strategy,
          shared_worktree: input.shared_worktree,
          isolation: input.team_isolation,
          team_board: input.team_board,
        },
        {
          runner: tool.runner!,
          cwd: ctx.cwd,
          emitEvent: ctx.emitEvent,
          parentToolCallId: ctx.toolCallId,
          parentSpan: ctx.span,
          semaphore: sem,
          depth: currentDepth + 1,
          signal: teamController.signal,
          subagentTimeoutMs: tool.subagentTimeoutMs,
          projectStateDir: ctx.projectStateDir,
          onMemberLaunch: (launch) => {
            broadcast.addMember(launch.mailbox, launch.done);
            registry.register({
              sessionId: launch.ownerId,
              objective: launch.objective,
              runSeq: nextRunSeq(tool),
              controller: launch.controller,
              done: launch.done,
              mailbox: launch.mailbox,
              quiet: true,
            });
          },
        },
      );
      return {
        conclusion: renderTeamResult(result),
        steps: result.members.reduce((n, m) => n + m.steps, 0),
        ok: result.members.some((m) => m.ok),
      };
    })();
    const tracked = done.then(
      (r) => r,
      (err) => ({
        conclusion: err instanceof Error ? err.message : String(err),
        steps: 0,
        ok: false,
      }),
    );
    registry.register({
      sessionId: teamId,
      objective: input.objective!,
      runSeq: teamRunSeq,
      controller: teamController,
      done: tracked,
      mailbox: broadcast.mailbox,
    });
    void tracked.finally(() => teamAdmit.lease.release());
    return {
      content:
        `team dispatched in background: ${teamId}
` +
        `members register individually as they launch — use action=list to discover their session_ids, ` +
        `action=steer with a member session_id corrects one member, action=steer on ${teamId} broadcasts to all running members, ` +
        `action=wait on ${teamId} for the merged result.`,
    };
  }
  try {
    const result = await runTeam(
      {
        objective: input.objective,
        members: input.team!,
        merge_strategy: input.merge_strategy,
        shared_worktree: input.shared_worktree,
        isolation: input.team_isolation,
        team_board: input.team_board,
      },
      {
        runner: tool.runner!,
        cwd: ctx.cwd,
        emitEvent: ctx.emitEvent,
        parentToolCallId: ctx.toolCallId,
        parentSpan: ctx.span,
        semaphore: sem,
        depth: currentDepth + 1,
        signal: ctx.signal,
        subagentTimeoutMs: tool.subagentTimeoutMs,
        projectStateDir: ctx.projectStateDir,
      },
    );
    return {
      content: renderTeamResult(result),
      isError: result.members.every((m) => !m.ok),
    };
  } catch (err) {
    return {
      content: `team run failed: ${(err as Error).message}`,
      isError: true,
    };
  } finally {
    teamAdmit.lease.release();
  }
}

function buildRunSpecs(input: TaskInput, ctx: ToolContext, currentDepth: number): SubagentRunSpec[] {
  // Fan-out mode: explicit tasks array.
  if (input.tasks && input.tasks.length > 0) {
    return input.tasks.map((t) => ({
      objective: t.objective,
      cwd: ctx.cwd,
      agentType: t.agent_type,
      tools: t.tools,
      model: t.model,
      maxSteps: t.maxSteps,
      depth: currentDepth + 1,
      outputSchema: t.output_schema,
      isolation: t.isolation,
      resumeSessionId: t.continue_session_id,
      context: t.context,
      forkMaxTokens: t.fork_max_tokens,
      omitMemory: t.omit_memory,
    }));
  }
  // CSV batch mode: each data row becomes a sub-agent objective.
  if (input.csv) {
    const rows = parseCsv(input.csv);
    if (rows.length === 0) return [];
    const headers = rows[0]!;
    const template = input.csv_template;
    return rows.slice(1).map((row) => {
      const colMap = new Map<string, string>();
      headers.forEach((h, i) => {
        colMap.set(h, row[i] ?? "");
      });
      const objective = template ? template.replace(/\{(\w+)\}/g, (_, key) => colMap.get(String(key)) ?? "") : row.join(" ");
      return {
        objective,
        cwd: ctx.cwd,
        agentType: input.agent_type,
        tools: input.tools,
        model: input.model,
        maxSteps: input.maxSteps,
        depth: currentDepth + 1,
        outputSchema: input.output_schema,
        isolation: input.isolation,
      };
    });
  }
  // Single-task mode.
  return [
    {
      objective: input.objective!,
      cwd: ctx.cwd,
      agentType: input.agent_type,
      tools: input.tools,
      model: input.model,
      maxSteps: input.maxSteps,
      depth: currentDepth + 1,
      outputSchema: input.output_schema,
      isolation: input.isolation,
      resumeSessionId: input.continue_session_id,
      context: input.context,
      forkMaxTokens: input.fork_max_tokens,
      omitMemory: input.omit_memory,
    },
  ];
}

async function executeFanout(
  tool: TaskTool,
  ctx: ToolContext,
  admission: SubagentAdmission,
  sem: SubagentAdmission["semaphore"],
  currentDepth: number,
  specs: SubagentRunSpec[],
): Promise<ToolResult> {
  const fanAdmit = admission.admit({
    via: "task",
    count: specs.length,
    depth: currentDepth,
    atomic: false,
    signal: ctx.signal,
  });
  if (!fanAdmit.ok) {
    return { content: fanAdmit.reason, isError: true };
  }
  if (fanAdmit.lease.granted < specs.length) {
    specs.length = fanAdmit.lease.granted;
  }
  try {
    const results = await Promise.all(
      specs.map(async (spec, i) => {
        // Session-global unique sequence for this dispatch (for UI labels).
        const runSeq = nextRunSeq(tool);
        // The sub-agent's stable id: a resumed run keeps its id; a fresh run
        // gets one now so the progress events (and the parent's returned
        // `session_id`) carry it from the very first "running" marker.
        const ownerId = spec.resumeSessionId ?? `sub_${randomUUID()}`;
        // Returns the emit promise: terminal states MUST be awaited before the
        // task result returns, or the result can persist ahead of them and a
        // replayed/live-folded run sticks in "running" forever. Relays of inner
        // events stay fire-and-forget by the callers that ignore the promise.
        const progress = (extra: {
          state?: "running" | "ok" | "failed" | undefined;
          event?: Event | undefined;
          summary?: string | undefined;
          steps?: number | undefined;
          usage?: UsageInfo | undefined;
          agentType?: string | undefined;
          model?: string | undefined;
        }): Promise<void> => {
          if (!ctx.emitEvent || !ctx.toolCallId) return Promise.resolve();
          return Promise.resolve(
            ctx.emitEvent({
              type: "subagent",
              parentToolCallId: ctx.toolCallId,
              index: i,
              objective: spec.objective,
              sessionId: ownerId,
              runSeq,
              ts: Date.now(),
              ...extra,
            }),
          ).catch(() => {});
        };
        progress({ state: "running" });
        // Self-heal: retry a transient failure once (rate-limit / overloaded /
        // timeout / network). Deterministic failures (bad model, empty result)
        // are not retried. Uses the shared classifier so the sub-agent retry
        // policy matches the agent loop's. Resume an existing run via
        // continue_session_id — do not memoize conclusions by objective.
        const isTransient = isTransientError;
        const runOnce = () => {
          // Each attempt gets its own linked controller: a timeout aborts only
          // that attempt, while a fresh retry is not born already-cancelled.
          const attemptTree = createCancelTree(ctx.signal);
          return sem.withPermit(
            () =>
              tool.runner!.run({
                ...spec,
                parentSpan: ctx.span,
                ownerId,
                signal: attemptTree.signal,
                onLiveEvent: (event) => progress({ event }),
              }),
            {
              signal: attemptTree.signal,
              timeoutMs: tool.subagentTimeoutMs,
              onTimeout: () => attemptTree.abort(),
            },
          );
        };
        try {
          let r = await runOnce();
          if (!r.ok && r.steps === 0 && isTransient(r.conclusion ?? "") && !ctx.signal?.aborted) {
            r = await runOnce();
          }
          await progress({
            state: r.ok ? "ok" : "failed",
            summary: r.conclusion,
            steps: r.steps,
            usage: r.usage,
            agentType: r.agentType,
            model: r.model,
          });
          // Roll sub-agent tokens into the parent only after it finishes.
          await emitParentUsage(ctx.emitEvent, r.usage, {
            kind: "subagent",
            parentToolCallId: ctx.toolCallId,
            subagentSessionId: r.sessionId ?? ownerId,
            ...(r.agentType ? { agentType: r.agentType } : {}),
            ...(r.model ? { model: r.model } : {}),
          });
          // Honour the runner's soft-failure flag (empty conclusion / provider
          // error): a non-throwing run with no conclusion is not a success.
          return {
            i,
            ok: r.ok,
            text: r.conclusion,
            steps: r.steps,
            sessionId: r.sessionId ?? ownerId,
            reachedTurnBudget: r.reachedTurnBudget === true,
          };
        } catch (err) {
          const msg = (err as Error).message;
          await progress({ state: "failed" });
          return {
            i,
            ok: false as const,
            text: msg,
            steps: 0,
            sessionId: ownerId,
            reachedTurnBudget: false,
          };
        }
      }),
    );
    if (results.length === 0) {
      return {
        content: "No tasks to run (CSV had no data rows or tasks array was empty).",
        isError: true,
      };
    }
    if (results.length === 1) {
      const r = results[0]!;
      // Surface the sub-agent's session_id so a follow-up can continue the SAME
      // sub-agent via `continue_session_id` instead of spawning a fresh one.
      const handle = r.sessionId ? ` session_id: ${r.sessionId} (pass as continue_session_id to continue this sub-agent)` : "";
      const budgetNote = r.reachedTurnBudget ? " [turn budget reached]" : "";
      const raw = r.ok
        ? `sub-agent completed in ${r.steps} step(s).${budgetNote}${handle}\n\nConclusion:\n\n${r.text}`
        : `sub-agent failed${budgetNote}: ${r.text}${handle}`;
      const spilled = await spillHeadTail(ctx, raw, `task:${r.sessionId ?? r.i}`);
      return {
        content: spilled.content,
        isError: !r.ok,
        artifactRef: spilled.artifactRef,
      };
    }
    const body = results.map((r) => `### Task ${r.i + 1} ${r.ok ? `(${r.steps} steps)` : "(FAILED)"}\n\n${r.text}`).join("\n\n---\n\n");
    const raw = `${results.length} sub-agents finished (${results.filter((r) => r.ok).length} ok).\n\n${body}`;
    const spilled = await spillHeadTail(ctx, raw, `task:fanout:${results.length}`);
    return {
      content: spilled.content,
      isError: results.some((r) => !r.ok),
      artifactRef: spilled.artifactRef,
    };
  } finally {
    fanAdmit.lease.release();
  }
}

function ensureAdmission(tool: {
  admission?: SubagentAdmission | undefined;
  maxDepth?: number | undefined;
  maxThreads?: number | undefined;
  maxTotal?: number | undefined;
}): SubagentAdmission {
  if (!tool.admission || !tool.admission.matchesLimits(tool.maxDepth, tool.maxThreads, tool.maxTotal)) {
    tool.admission = new SubagentAdmission({
      maxDepth: tool.maxDepth,
      maxThreads: tool.maxThreads,
      maxTotal: tool.maxTotal,
    });
  }
  return tool.admission;
}
