// Detached (child-process) background dispatch — extracted from task.ts under
// the size ratchet. Writes the spec, spawns the worker, bridges steer and
// interrupt onto the file/process transport, and registers the job with the
// same controller/done/mailbox contract the in-process path uses: the
// registry and control plane stay transport-unaware.

import type { Event } from "../types.js";
import type { BackgroundSubagentRegistry, SubagentMailbox } from "./subagentJobs.js";
import { spawnDetachedSubagent } from "../subagent/detachedSpawn.js";

export interface DetachedContext {
  stateDir: string;
  permissionMode: "ask" | "auto" | "yolo";
  permissionRules: string[];
  permissionRuleBuckets?: { allow: string[]; ask: string[]; deny: string[] };
  sandboxSnapshot: Record<string, unknown>;
  deliveryRoots: () => string[];
  artifactStoreDir?: string;
  scratchDir?: string;
  projectStateDir?: string;
  forkEvents?: () => unknown[];
  timeoutMs?: number;
  maxCostUSD?: number;
  enabled: boolean;
  endpoint?: import("../subagent/detachedSpec.js").DetachedEndpointSnapshot;
}

interface TeamMemberInput {
  role: "leader" | "worker" | "specialist";
  objective?: string;
  name?: string;
  agent_type?: string;
  tools?: string[];
  model?: string;
  maxSteps?: number;
}

interface TaskInput {
  objective?: string;
  agent_type?: "explore" | "plan" | "worker" | (string & {});
  model?: string;
  maxSteps?: number;
  isolation?: string;
  context?: string;
  fork_max_tokens?: number;
  continue_session_id?: string;
  omit_memory?: boolean;
  output_schema?: Record<string, unknown>;
}

export async function dispatchDetachedSubagent(args: {
  dc: DetachedContext;
  ctx: { cwd: string; sessionId?: string };
  input: TaskInput;
  ownerId: string;
  runSeq: number;
  currentDepth: number;
  controller: AbortController;
  mailbox: SubagentMailbox;
  progress: (extra: {
    state?: "running" | "ok" | "failed" | "interrupted";
    event?: Event;
    summary?: string;
    steps?: number;
  }) => void;
  sem: {
    withPermit<T>(
      fn: () => Promise<T>,
      opts: { signal: AbortSignal; timeoutMs?: number; onTimeout?: () => void },
    ): Promise<T>;
  };
  timeoutMs?: number;
  registry: BackgroundSubagentRegistry;
}): Promise<{ content: string }> {
  const { dc, ctx, input, ownerId, runSeq, currentDepth, controller, mailbox, progress, sem, registry } = args;
  const spawned = await spawnDetachedSubagent({
    stateDir: dc.stateDir,
    spec: {
      version: 1,
      cwd: ctx.cwd,
      objective: input.objective!,
      agentType: input.agent_type,
      model: input.model,
      maxSteps: input.maxSteps,
      depth: currentDepth + 1,
      isolation: input.isolation === "worktree" ? "worktree" : "none",
      context: input.context === "fork" ? "fork" : "fresh",
      forkEvents: input.context === "fork" ? (dc.forkEvents?.() as never[] | undefined) : undefined,
      forkMaxTokens: input.fork_max_tokens,
      continueSessionId: input.continue_session_id,
      omitMemory: input.omit_memory ?? false,
      outputSchema: input.output_schema,
      ...(dc.endpoint ? { endpoint: dc.endpoint } : {}),
      ...(dc.endpoint ? { endpoint: dc.endpoint } : {}),
      permissions: {
        mode: dc.permissionMode,
        rules: dc.permissionRules,
        ...(dc.permissionRuleBuckets ? { ruleBuckets: dc.permissionRuleBuckets } : {}),
      },
      sandbox: dc.sandboxSnapshot,
      deliveryRoots: dc.deliveryRoots(),
      scratchDir: dc.scratchDir,
      projectStateDir: dc.projectStateDir,
      artifactStoreDir: dc.artifactStoreDir,
      sessionId: ownerId,
      parentSessionId: ctx.sessionId ?? "unknown",
      ownerId,
      timeoutMs: dc.timeoutMs,
      maxCostUSD: dc.maxCostUSD,
    },
  });

  // Steer bridge: registry pushes into the in-memory lane; forward each item
  // to the child's mailbox file. Same ordering, single-threaded append.
  const origPush = mailbox.items.push.bind(mailbox.items);
  mailbox.items.push = (...items) => {
    for (const item of items) void spawned.steer(item.text);
    return origPush(...items);
  };

  // Interrupt bridge: abort means killing the child process group.
  const innerAbort = controller.abort.bind(controller);
  controller.abort = ((reason?: unknown) => {
    spawned.kill();
    return innerAbort(reason);
  }) as typeof controller.abort;

  const done = sem
    .withPermit(() => spawned.done, {
      signal: controller.signal,
      timeoutMs: args.timeoutMs,
      onTimeout: () => controller.abort(),
    })
    .then(async (r) => {
      await Promise.resolve(
        progress({
          state: controller.signal.aborted ? "interrupted" : r.ok ? "ok" : "failed",
          summary: r.conclusion,
          steps: r.steps,
        }),
      ).catch(() => undefined);
      return r;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      progress({ state: "failed" });
      return { conclusion: msg, steps: 0, ok: false as const };
    });

  registry.register({ sessionId: ownerId, objective: input.objective!, runSeq, controller, done, mailbox });
  return {
    content:
      `Background sub-agent started (detached process).\n\n` +
      `session_id: ${ownerId}\nstatus: running\n\n` +
      `It runs independently; you will get a one-time completion summary when ` +
      `it finishes. Use task({ action: "list" }) to check, ` +
      `task({ action: "wait", session_id }) to block, or ` +
      `task({ action: "interrupt", session_id }) to stop it.`,
  };
}

/** Detached team dispatch: the whole orchestration becomes ONE child
 * process. The team is the atomic control unit — member-level steer and
 * per-member registry entries do not cross the process boundary, because
 * member-independent detach would orphan the merge step when the
 * orchestration dies. Interrupt reaches the entire tree through the process
 * group; the merged result lands in the same result-file contract. */
export async function dispatchDetachedTeam(args: {
  dc: DetachedContext;
  ctx: { cwd: string; sessionId?: string };
  input: TaskInput & {
    team: TeamMemberInput[];
    merge_strategy?: "leader_summary" | "voting" | "concat";
    shared_worktree?: boolean;
    team_isolation?: "per-member" | "shared" | "none";
    team_board?: boolean;
  };
  teamId: string;
  runSeq: number;
  currentDepth: number;
  controller: AbortController;
  sem: {
    withPermit<T>(
      fn: () => Promise<T>,
      opts: { signal: AbortSignal; timeoutMs?: number; onTimeout?: () => void },
    ): Promise<T>;
  };
  timeoutMs?: number;
  registry: BackgroundSubagentRegistry;
}): Promise<{ content: string }> {
  const { dc, ctx, input, teamId, runSeq, currentDepth, controller, sem, registry } = args;
  const spawned = await spawnDetachedSubagent({
    stateDir: dc.stateDir,
    spec: {
      version: 1,
      cwd: ctx.cwd,
      objective: input.objective!,
      depth: currentDepth + 1,
      isolation: "none",
      context: "fresh",
      omitMemory: false,
      permissions: {
        mode: dc.permissionMode,
        rules: dc.permissionRules,
        ...(dc.permissionRuleBuckets ? { ruleBuckets: dc.permissionRuleBuckets } : {}),
      },
      sandbox: dc.sandboxSnapshot,
      deliveryRoots: dc.deliveryRoots(),
      scratchDir: dc.scratchDir,
      projectStateDir: dc.projectStateDir,
      artifactStoreDir: dc.artifactStoreDir,
      sessionId: teamId,
      parentSessionId: ctx.sessionId ?? "unknown",
      ownerId: teamId,
      timeoutMs: dc.timeoutMs,
      maxCostUSD: dc.maxCostUSD,
      team: {
        members: input.team,
        merge_strategy: input.merge_strategy,
        shared_worktree: input.shared_worktree,
        isolation: input.team_isolation,
        team_board: input.team_board,
      },
    },
  });

  const innerAbort = controller.abort.bind(controller);
  controller.abort = ((reason?: unknown) => {
    spawned.kill();
    return innerAbort(reason);
  }) as typeof controller.abort;

  const done = sem
    .withPermit(() => spawned.done, {
      signal: controller.signal,
      timeoutMs: args.timeoutMs,
      onTimeout: () => controller.abort(),
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      return { conclusion: msg, steps: 0, ok: false as const, outcome: "failed" };
    });

  // No mailbox lane: the team child consumes no steers in v1 — the registry
  // entry is complete without one because wait/interrupt are the control
  // surface that crosses the boundary meaningfully.
  registry.register({ sessionId: teamId, objective: input.objective!, runSeq, controller, done });
  return {
    content:
      `team dispatched in background as a detached process: ${teamId}\n` +
      `members run inside the team process as its internal fan-out — they do not register individually. ` +
      `Use action=wait on ${teamId} for the merged result, action=interrupt to stop the whole team. ` +
      `Member-level steer is unavailable in this mode.`,
  };
}
